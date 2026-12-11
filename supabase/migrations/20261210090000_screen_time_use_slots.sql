-- Screen time's use timeline: a day may carry use_slots, the minutes of use in each 15-minute period from local midnight (96 numbers,
-- 0 to 15). It says when the phone was in use and for how long, never which app, and it is the one thing an iPhone can report
-- (through Screen Time's use steps); an Android phone sends it beside its other numbers. Only the closed key list in
-- waldo.screen_time_ingest moves, and a use_slots that is not a list of 96 is refused here as well as by the Worker's schema.
-- Grants, stored rows, consent and the 90-day retention stay as they are.
-- Down: supabase/rollback/20261210090000_screen_time_use_slots.down.sql restores the body from 20261202090000_screen_time_ios.sql.

create or replace function waldo.screen_time_ingest(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := waldo.screen_time_owner('ingest', p_do_name, p_payload, p_at, p_sig);
  v_body jsonb; v_id text; v_prior waldo.screen_time_requests; v_epoch integer; v_device uuid; v_day jsonb; v_date date; v_today date;
  v_refusal jsonb; v_results jsonb := '[]'::jsonb; v_result jsonb;
begin
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  perform 1 from waldo.owners where id = v_owner for update;
  if octet_length(p_payload) > 65536 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object'
    or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('request_id', 'expected_epoch', 'device_id', 'days')) then return '{"error":"invalid_request"}'; end if;
  v_id := v_body->>'request_id';
  if jsonb_typeof(v_body->'request_id') is distinct from 'string' or v_id !~ '^[A-Za-z0-9_-]{8,96}$'
    or jsonb_typeof(v_body->'expected_epoch') is distinct from 'number' or (v_body->>'expected_epoch') !~ '^[0-9]{1,9}$'
    or jsonb_typeof(v_body->'device_id') is distinct from 'string' or (v_body->>'device_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or jsonb_typeof(v_body->'days') is distinct from 'array' or jsonb_array_length(v_body->'days') not between 1 and 14 then return '{"error":"invalid_request"}'; end if;
  -- The summary's own shape is the contract's, checked by the Worker; here its keys are closed and its identity is checked.
  if exists (select 1 from jsonb_array_elements(v_body->'days') d where jsonb_typeof(d) is distinct from 'object'
      or exists (select 1 from jsonb_object_keys(d) k where k not in ('day', 'timezone', 'platform', 'coverage', 'screen_on_minutes', 'pickups', 'unlocks',
        'late_night_minutes', 'late_night_window', 'first_use_at', 'last_use_at', 'categories', 'use_slots'))
      or jsonb_typeof(d->'day') is distinct from 'string' or (d->>'day') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or jsonb_typeof(d->'timezone') is distinct from 'string' or not exists (select 1 from pg_timezone_names where name = d->>'timezone')
      or d->>'platform' is null or d->>'platform' not in ('android', 'ios') or d->>'coverage' is null or d->>'coverage' not in ('complete', 'partial', 'none')
      or (d ? 'use_slots' and (jsonb_typeof(d->'use_slots') is distinct from 'array' or jsonb_array_length(d->'use_slots') <> 96)))
    or (select count(distinct d->>'day') from jsonb_array_elements(v_body->'days') d) <> jsonb_array_length(v_body->'days') then return '{"error":"invalid_request"}'; end if;
  select * into v_prior from waldo.screen_time_requests where owner_id = v_owner and request_id = v_id;
  if found then
    if v_prior.operation <> 'ingest' or v_prior.payload_digest <> md5(p_payload) then return '{"error":"idempotency_conflict"}'; end if;
    return jsonb_set(v_prior.response, '{replayed}', 'true');
  end if;
  v_refusal := waldo.screen_time_refusal(v_owner, array['storage_compute']);
  if v_refusal is not null then return v_refusal; end if;
  select epoch into v_epoch from waldo.screen_time_scopes where owner_id = v_owner and purpose = 'storage_compute';
  if (v_body->>'expected_epoch')::integer <> v_epoch then return '{"error":"epoch_conflict"}'; end if;
  v_device := (v_body->>'device_id')::uuid;
  -- Eight devices at most, so the agent's device numbers stay small; a reinstall is a new installation id.
  if not exists (select 1 from waldo.screen_time_days where owner_id = v_owner and device_id = v_device)
    and (select count(distinct device_id) from waldo.screen_time_days where owner_id = v_owner) >= 8 then return '{"error":"invalid_request"}'; end if;
  for v_day in select d from jsonb_array_elements(v_body->'days') d order by d->>'day' loop
    begin v_date := (v_day->>'day')::date; exception when others then return '{"error":"invalid_request"}'; end;
    v_today := (now() at time zone (v_day->>'timezone'))::date;
    if v_date > v_today + 1 or v_date < v_today - 14 then
      v_results := v_results || jsonb_build_array(jsonb_build_object('day', v_day->>'day', 'status', 'rejected', 'reason', 'out_of_window'));
      continue;
    end if;
    insert into waldo.screen_time_days (owner_id, device_id, day, epoch, summary) values (v_owner, v_device, v_date, v_epoch, v_day)
      on conflict (owner_id, device_id, day) do update set summary = excluded.summary, epoch = excluded.epoch, received_at = now();
    v_results := v_results || jsonb_build_array(jsonb_build_object('day', v_day->>'day', 'status', 'accepted'));
  end loop;
  v_result := jsonb_build_object('request_id', v_id, 'replayed', false, 'results', v_results);
  insert into waldo.screen_time_requests (owner_id, request_id, operation, payload_digest, response) values (v_owner, v_id, 'ingest', md5(p_payload), v_result);
  return v_result;
end $$;
