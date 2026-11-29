-- The night fact for NIGHT_RULE: whether it is the owner's usual time asleep right now, learned from their recent nights.
-- - waldo.health_night_read takes {timezone}, the IANA zone the owner object holds for them, and answers {night: true|false|null}.
-- - Usual sleep is the median start and end of the owner's nights over the last fourteen days, from sleep_duration samples under
--   a live storage_compute consent, each placed at its own UTC offset. Fewer than five nights, or no live consent, is null.
-- - Only the yes, the no or the null leaves the health plane: no time, duration or count (ADR-0081). The runtime keeps it for
--   one run as "night now", and when it is null falls back to the owner's day as before.
-- Writes nothing and adds no table. Router-signed, anon execute only, as the sibling health reads. Applying it ahead of the
-- Worker that calls it is safe: nothing calls it until NIGHT_RULE is on.
create or replace function waldo.health_night_read(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_zone text; v_now integer; v_nights integer; v_start double precision; v_end double precision;
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.night_read.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 128 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k <> 'timezone')
    or jsonb_typeof(v_body->'timezone') is distinct from 'string' then return '{"error":"invalid_request"}'; end if;
  v_zone := v_body->>'timezone';
  if not exists (select 1 from pg_catalog.pg_timezone_names z where z.name = v_zone) then return '{"error":"invalid_request"}'; end if;
  -- Minutes from local noon, so a night that crosses midnight is one unbroken span and its median is a plain one.
  v_now := ((extract(hour from (statement_timestamp() at time zone v_zone)) * 60 + extract(minute from (statement_timestamp() at time zone v_zone)))::integer + 720) % 1440;
  with live as (
    select s.source from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
    where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null
      and exists (select 1 from waldo.health_scopes m join waldo.health_consents mc on mc.id = m.consent_id
        where m.owner_id = v_owner and m.source = s.source and m.purpose = 'model_processing' and mc.withdrawn_at is null)
  ), nights as (
    select ((extract(hour from h.start_at at time zone 'UTC' + make_interval(mins => h.utc_offset_minutes)) * 60
             + extract(minute from h.start_at at time zone 'UTC' + make_interval(mins => h.utc_offset_minutes)))::integer + 720) % 1440 as s,
           ((extract(hour from h.end_at at time zone 'UTC' + make_interval(mins => h.utc_offset_minutes)) * 60
             + extract(minute from h.end_at at time zone 'UTC' + make_interval(mins => h.utc_offset_minutes)))::integer + 720) % 1440 as e
    from live l join waldo.health_samples h on h.owner_id = v_owner and h.source = l.source
    where h.signal = 'sleep_duration' and h.payload is not null and h.utc_offset_minutes is not null
      and h.day >= (statement_timestamp() at time zone 'UTC')::date - 14
      and h.end_at - h.start_at between interval '2 hours' and interval '16 hours'
  )
  select count(*), percentile_cont(0.5) within group (order by s), percentile_cont(0.5) within group (order by e) into v_nights, v_start, v_end from nights;
  if v_nights < 5 then return '{"night":null}'; end if;
  return jsonb_build_object('night', case when v_start <= v_end then v_now >= v_start and v_now < v_end else v_now >= v_start or v_now < v_end end);
exception
  when data_exception then return '{"error":"invalid_request"}';
end $$;
revoke all on function waldo.health_night_read(text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function waldo.health_night_read(text, text, bigint, text) to anon;
