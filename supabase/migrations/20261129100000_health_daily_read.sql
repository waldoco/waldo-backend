-- Long-history health reads for baselines (rebuild decision 6): the owner's normal, today's deviation from it, and the same
-- week last year.
-- - waldo.health_daily_read takes {from, to, signals}: at most 400 days ending no later than today, at most 8 signals. It
--   answers one row per source, signal, method and day: the count, mean, sum and newest (by end time, as get_health folds a night) of that day's numeric values (HRV and wrist
--   temperature keep their method apart, never blended), from samples under a
--   live storage_compute and model_processing consent for that source (health_plane.sql's rule for rows going to a model;
--   every caller is a model tool), as health_series_read does. No sample, time or method leaves; the runtime folds the day
--   (sum or mean per signal) and the numbers stay in the turn that asked (ADR-0081, turn_only_output).
-- - History may be longer than one call reads (no limit with long-history consent). A caller pages by window: a range over
--   400 days is refused whole with reason window_over_400_days and max_days, never cut short. Aggregates over the whole
--   history come from waldo.health_aggregate in one call.
-- Writes nothing and adds no table. Router-signed, anon execute only, as the sibling health reads. Applying it ahead of the
-- Worker that calls it is safe: nothing calls it until the baseline tool is registered.
create or replace function waldo.health_daily_read(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid; v_body jsonb; v_from date; v_to date; v_signals text[];
  v_all constant text[] := array['sleep_duration','sleep_efficiency','overnight_hrv','resting_heart_rate','daylight_duration','movement_duration','heart_rate_window','hrv_window','spo2','respiratory_rate','steps_window','active_energy_window',
    'wrist_temperature','walking_heart_rate_average','vo2_max','heart_rate_recovery','mindful_duration','body_mass','body_fat_percentage','lean_body_mass','stand_hour'];
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.daily_read.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 512 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('from','to','signals')) then return '{"error":"invalid_request"}'; end if;
  if jsonb_typeof(v_body->'from') is distinct from 'string' or (v_body->>'from') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or jsonb_typeof(v_body->'to') is distinct from 'string' or (v_body->>'to') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return '{"error":"invalid_request"}'; end if;
  v_from := (v_body->>'from')::date; v_to := (v_body->>'to')::date;
  if v_to - v_from > 399 then return '{"error":"invalid_request","reason":"window_over_400_days","max_days":400}'; end if;
  if v_to < v_from or v_to > (now() at time zone 'UTC')::date + 1 then return '{"error":"invalid_request"}'; end if;
  if jsonb_typeof(v_body->'signals') is distinct from 'array' or jsonb_array_length(v_body->'signals') not between 1 and 8
    or exists (select 1 from jsonb_array_elements(v_body->'signals') s where jsonb_typeof(s) is distinct from 'string' or not ((s #>> '{}') = any (v_all))) then return '{"error":"invalid_request"}'; end if;
  select array_agg(distinct s #>> '{}') into v_signals from jsonb_array_elements(v_body->'signals') s;
  return (
    with live as (
      select s.source from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
      where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null and exists (select 1 from waldo.health_scopes m join waldo.health_consents mc on mc.id = m.consent_id
        where m.owner_id = v_owner and m.source = s.source and m.purpose = 'model_processing' and mc.withdrawn_at is null)
    ), days as (
      select l.source, h.signal, h.payload->>'method' as method, h.day, count(*) as n, avg((h.payload->>'value')::double precision) as mean,
        (array_agg((h.payload->>'value')::double precision order by h.end_at desc, h.sample_id desc))[1] as newest, sum((h.payload->>'value')::double precision) as total
      from live l join waldo.health_samples h on h.owner_id = v_owner and h.source = l.source
      where h.payload is not null and jsonb_typeof(h.payload->'value') = 'number' and h.day between v_from and v_to and h.signal = any (v_signals)
      group by l.source, h.signal, h.payload->>'method', h.day
    )
    select jsonb_build_object(
      'access', case
        when exists (select 1 from live) then 'granted'
        when exists (select 1 from waldo.health_consents c where c.owner_id = v_owner and c.purpose = 'storage_compute') then 'consent_withdrawn'
        else 'consent_required' end,
      'days', coalesce((select jsonb_agg(jsonb_build_object('source', d.source, 'signal', d.signal, 'method', d.method, 'day', d.day, 'n', d.n, 'mean', d.mean, 'sum', d.total, 'newest', d.newest) order by d.source, d.signal, d.method, d.day) from days d), '[]'::jsonb))
  );
exception
  when data_exception then return '{"error":"invalid_request"}';
end $$;

revoke all on function waldo.health_daily_read(text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function waldo.health_daily_read(text, text, bigint, text) to anon;
