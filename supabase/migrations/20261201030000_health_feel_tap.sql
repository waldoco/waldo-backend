-- The feel tap (owner ruling 17, 30 November: C4, stored on the health plane): how the owner says they feel, 1 to 5, an input
-- to Form (form.v11). It is a health fact the owner states, kept beside meals and workouts in waldo.health_logs, never a device
-- source, so the producer never takes it for the day's source.
-- WRITTEN, NOT APPLIED: applying it needs the owner's go.
-- - health_logs.kind gains 'feel' and health_logs.source gains 'app'. Nothing else about the table changes.
-- - waldo.health_feel_add(do_name, payload, at, sig) is new. Payload {"value":1-5,"day":"YYYY-MM-DD","at":"<instant>"}: an
--   integer from 1 to 5, the owner's local day of the tap and when it was tapped. Like a meal, it is kept only under live
--   storage_compute consent on some source: without it the answer is 0 and nothing is written. Answers the new id.
-- - waldo.health_feel_read(do_name, payload, at, sig) is new. Payload {"day":"YYYY-MM-DD"}: the owner's latest tap of that
--   day, {"value":n,"at":"..."}, or {"value":null}; also only under live storage consent.
-- Both router-signed and granted to anon as the other health RPCs are. Owner erase already deletes health_logs.
-- Rollback: supabase/rollback/20261201030000_health_feel_tap.down.sql drops the two functions and leaves the widened checks.
alter table waldo.health_logs drop constraint health_logs_kind_check;
alter table waldo.health_logs add constraint health_logs_kind_check check (kind in ('meal', 'workout', 'feel'));
alter table waldo.health_logs drop constraint health_logs_source_check;
alter table waldo.health_logs add constraint health_logs_source_check check (source in ('telegram', 'whatsapp', 'console', 'app'));

create function waldo.health_feel_add(p_do_name text, p_payload text, p_at bigint, p_sig text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_id bigint;
begin
  if p_do_name is null or p_payload is null
    or waldo.router_signed('health.feel_add.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  v_owner := waldo.owner_id_for(p_do_name);
  if v_owner is null then return null; end if;
  if octet_length(p_payload) > 256 then return -1; end if;
  begin v_body := p_payload::jsonb; exception when others then return -1; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('value', 'day', 'at'))
    or jsonb_typeof(v_body->'value') is distinct from 'number' or (v_body->>'value') !~ '^[1-5]$'
    or jsonb_typeof(v_body->'day') is distinct from 'string' or (v_body->>'day') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or jsonb_typeof(v_body->'at') is distinct from 'string' then return -1; end if;
  if not exists (select 1 from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
    where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null) then return 0; end if;
  insert into waldo.health_logs (owner_id, kind, logged_at, source, payload)
    values (v_owner, 'feel', (v_body->>'at')::timestamptz, 'app', jsonb_build_object('value', (v_body->>'value')::int, 'day', (v_body->>'day')::date::text))
    returning id into v_id;
  return v_id;
exception
  when data_exception then return -1;
end $$;

create function waldo.health_feel_read(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_row waldo.health_logs;
begin
  if p_do_name is null or p_payload is null
    or waldo.router_signed('health.feel_read.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  v_owner := waldo.owner_id_for(p_do_name);
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k <> 'day')
    or jsonb_typeof(v_body->'day') is distinct from 'string' or (v_body->>'day') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return '{"error":"invalid_request"}'; end if;
  if not exists (select 1 from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
    where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null) then return '{"error":"consent_required"}'; end if;
  select * into v_row from waldo.health_logs where owner_id = v_owner and kind = 'feel' and payload->>'day' = v_body->>'day' order by logged_at desc, id desc limit 1;
  if v_row.id is null then return '{"value":null}'; end if;
  return jsonb_build_object('value', (v_row.payload->>'value')::int, 'at', to_char(v_row.logged_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
end $$;

revoke all on function waldo.health_feel_add(text, text, bigint, text) from public, anon, authenticated, service_role;
revoke all on function waldo.health_feel_read(text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function waldo.health_feel_add(text, text, bigint, text) to anon;
grant execute on function waldo.health_feel_read(text, text, bigint, text) to anon;
