-- Long health history with consent (rebuild decision 6; owner ruling 29 Nov on onboarding; HEALTH_PLANE_AMENDMENT.md
-- "Draft: long history with consent"). WRITTEN, NOT APPLIED: applying it needs the owner's go, and the amendment must be
-- accepted first.
-- - waldo.health_long_history: one row per owner, the optional long-history consent with its copy version, granted and
--   withdrawn times. Separate from the storage and model consents; a grant needs live storage consent.
-- - waldo.health_raw_horizon(owner): the oldest end time a raw reading may have. No limit with a live grant (owner ruling
--   29 Nov: the full phone and wearable history is ingested at onboarding and kept), 90 days back otherwise. Ingest drops readings older than it; the retention sweep deletes raw readings older than it, so a
--   withdrawal returns the owner to 90 days at the next sweep.
-- - health_long_history_change: router-signed, anon execute only, payload {request_id, action: grant|withdraw, version,
--   expected_epoch}. The server owns the epoch (0 before any change); a stale expected_epoch is refused, and a request_id
--   seen before answers its first response (waldo.health_requests, operation long_history) unless the payload differs.
--   App route: POST /app/v1/health/long-history.
-- - The onboarding history upload (owner ruling 29 Nov): health_ingest takes an optional history {kind, cursor} in place of
--   the anchors. A history chunk skips the live sync's anchor (so years of upload never move it) and records progress per
--   source and kind in waldo.health_history_kinds (cursor, chunks, samples); a replay changes nothing. The app resumes from
--   health_history_progress (router-signed, anon execute only), which returns counts and cursors, never readings, and
--   whether long history is granted, with the horizon: the oldest day ingest keeps (null while long history is granted,
--   90 days back otherwise), so the app never sends readings that would be dropped. A cursor older than a withdrawal (storage consent for its source, which deleted the
--   readings, or long history, which deleted those past 90 days) is dropped there and by the long-history withdrawal, so
--   the app sends that history again after a new grant instead of resuming past it.
-- - health_ingest, health_retention_apply and health_retention_sweep are re-created from their latest definitions
--   (20261116110200, 20261105180000) with the 90-day raw-reading cut replaced by the horizon; nothing else changes.
create table if not exists waldo.health_long_history (
  owner_id uuid primary key references waldo.owners(id) on delete cascade,
  version integer not null check (version >= 1),
  epoch integer not null default 0,
  granted_at timestamptz,
  withdrawn_at timestamptz,
  check (granted_at is not null or withdrawn_at is not null)
);
alter table waldo.health_long_history enable row level security;
revoke all on table waldo.health_long_history from public, anon, authenticated;

create table if not exists waldo.health_history_kinds (
  owner_id uuid not null references waldo.owners(id) on delete cascade,
  source text not null, kind text not null,
  cursor text not null check (char_length(cursor) between 1 and 512),
  chunks integer not null default 0, samples integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (owner_id, source, kind)
);
alter table waldo.health_history_kinds enable row level security;
revoke all on table waldo.health_history_kinds from public, anon, authenticated;

create or replace function waldo.health_history_progress(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid;
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.history_progress.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  delete from waldo.health_history_kinds k where k.owner_id = v_owner and k.updated_at <= (
    select max(c.withdrawn_at) from waldo.health_consents c where c.owner_id = v_owner and c.source = k.source and c.purpose = 'storage_compute');
  return jsonb_build_object('horizon', (select case when h = '-infinity'::timestamptz then null else to_char(h at time zone 'UTC', 'YYYY-MM-DD') end from waldo.health_raw_horizon(v_owner) h),
    'long_history', exists (select 1 from waldo.health_long_history l where l.owner_id = v_owner and l.granted_at is not null and l.withdrawn_at is null),
    'kinds', coalesce((select jsonb_agg(jsonb_build_object('source', source, 'kind', kind, 'cursor', cursor, 'chunks', chunks, 'samples', samples)
    order by source, kind) from waldo.health_history_kinds where owner_id = v_owner), '[]'::jsonb));
end $$;
revoke all on function waldo.health_history_progress(text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function waldo.health_history_progress(text, text, bigint, text) to anon;

create or replace function waldo.health_raw_horizon(p_owner uuid) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select case when exists (select 1 from waldo.health_long_history l where l.owner_id = p_owner and l.granted_at is not null and l.withdrawn_at is null)
    then '-infinity'::timestamptz else now() - interval '90 days' end $$;
revoke all on function waldo.health_raw_horizon(uuid) from public, anon, authenticated, service_role;

create or replace function waldo.health_long_history_change(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_action text; v_version integer; v_id text; v_prior waldo.health_requests; v_epoch integer; v_result jsonb;
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.long_history_change.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active' for update of o;
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 256 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('request_id','action','version','expected_epoch'))
    or coalesce(v_body->>'request_id' ~ '^[A-Za-z0-9_-]{8,96}$', false) is false
    or coalesce((v_body->>'action') in ('grant','withdraw'), false) is false
    or jsonb_typeof(v_body->'version') is distinct from 'number' or (v_body->>'version') !~ '^[1-9][0-9]{0,3}$'
    or jsonb_typeof(v_body->'expected_epoch') is distinct from 'number' or (v_body->>'expected_epoch') !~ '^[0-9]{1,9}$' then return '{"error":"invalid_request"}'; end if;
  v_id := v_body->>'request_id'; v_action := v_body->>'action'; v_version := (v_body->>'version')::integer;
  select * into v_prior from waldo.health_requests where owner_id = v_owner and request_id = v_id;
  if found then
    if v_prior.operation <> 'long_history' or v_prior.payload_digest <> md5(p_payload) then return '{"error":"idempotency_conflict"}'; end if;
    return jsonb_set(v_prior.response, '{replayed}', 'true');
  end if;
  select coalesce((select epoch from waldo.health_long_history where owner_id = v_owner), 0) into v_epoch;
  if v_epoch <> (v_body->>'expected_epoch')::integer then return '{"error":"epoch_conflict"}'; end if;
  if v_action = 'grant' then
    if not exists (select 1 from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
      where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null) then return '{"error":"consent_required"}'; end if;
    insert into waldo.health_long_history(owner_id, version, epoch, granted_at, withdrawn_at) values (v_owner, v_version, v_epoch + 1, now(), null)
      on conflict (owner_id) do update set version = excluded.version, epoch = excluded.epoch, granted_at = now(), withdrawn_at = null;
  else
    insert into waldo.health_long_history(owner_id, version, epoch, granted_at, withdrawn_at) values (v_owner, v_version, v_epoch + 1, null, now())
      on conflict (owner_id) do update set epoch = excluded.epoch, withdrawn_at = now();
    -- The next sweep deletes raw readings older than 90 days; the upload's resume cursors go now, so a new grant resends.
    delete from waldo.health_history_kinds where owner_id = v_owner;
  end if;
  v_result := jsonb_build_object('long_history', case when v_action = 'grant' then 'granted' else 'withdrawn' end, 'epoch', v_epoch + 1, 'replayed', false);
  insert into waldo.health_requests(owner_id, request_id, operation, payload_digest, response) values (v_owner, v_id, 'long_history', md5(p_payload), v_result);
  return v_result;
end $$;
revoke all on function waldo.health_long_history_change(text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function waldo.health_long_history_change(text, text, bigint, text) to anon;

create or replace function waldo.health_ingest(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid; v_body jsonb; v_source text; v_id text; v_prior waldo.health_requests; v_scope waldo.health_scopes; v_consent waldo.health_consents;
  v_epoch integer; v_anchor text; v_change jsonb; v_signal text; v_sample_id text; v_revision bigint; v_day date; v_start timestamptz; v_end timestamptz;
  v_offset integer; v_value numeric; v_unit text; v_lo numeric; v_hi numeric; v_windowed boolean; v_stored waldo.health_samples; v_local_start date; v_local_end date;
  v_accepted integer := 0; v_deleted integer := 0; v_ignored integer := 0; v_now_epoch bigint := extract(epoch from now())::bigint; v_result jsonb;
  v_per_sample boolean; v_index integer; v_rejected jsonb := '[]'; v_history boolean;
  v_signals constant text[] := array['sleep_duration','sleep_efficiency','sleep_midpoint','overnight_hrv','resting_heart_rate','daylight_duration','movement_duration','heart_rate_window','hrv_window','spo2','respiratory_rate','steps_window','active_energy_window','workout',
    'wrist_temperature','walking_heart_rate_average','vo2_max','heart_rate_recovery','mindful_duration',
    'body_mass','body_fat_percentage','lean_body_mass','stand_hour','nutrition','heart_rate_bins_window'];
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.ingest.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active' for update of o;
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 98304 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' then return '{"error":"invalid_request"}'; end if;
  v_id := v_body->>'request_id'; v_source := v_body->>'source';
  if v_id is null or v_id !~ '^[A-Za-z0-9_-]{8,96}$' or v_source is null or v_source not in ('apple','samsung','health_connect','whoop') then return '{"error":"invalid_request"}'; end if;
  if v_body ? 'rejection' and v_body->'rejection' is distinct from '"per_sample"'::jsonb then return '{"error":"invalid_request"}'; end if;
  v_per_sample := v_body ? 'rejection';
  select * into v_prior from waldo.health_requests where owner_id = v_owner and request_id = v_id;
  if found and (v_prior.operation <> 'ingest' or v_prior.payload_digest <> md5(p_payload)) then return '{"error":"idempotency_conflict"}'; end if;
  select * into v_scope from waldo.health_scopes where owner_id = v_owner and source = v_source and purpose = 'storage_compute' for update;
  select * into v_consent from waldo.health_consents where id = v_scope.consent_id;
  if v_consent.id is null then return '{"error":"consent_required"}'; end if;
  if v_consent.withdrawn_at is not null then return '{"error":"consent_withdrawn"}'; end if;
  v_epoch := v_scope.epoch;
  -- A replay cannot bypass a later withdrawal or epoch change.
  if v_prior.request_id is not null then
    if v_epoch is distinct from (v_prior.response->>'consent_epoch')::integer then return '{"error":"epoch_conflict"}'; end if;
    return jsonb_set(v_prior.response, '{replayed}', 'true');
  end if;
  if (v_body->>'consent_epoch') is null or (v_body->>'consent_epoch') !~ '^[0-9]{1,9}$' then return '{"error":"invalid_request"}'; end if;
  if (v_body->>'consent_epoch')::integer <> v_epoch then return '{"error":"epoch_conflict"}'; end if;
  v_history := v_body ? 'history';
  if jsonb_typeof(v_body->'samples') is distinct from 'array' or jsonb_typeof(v_body->'deletions') is distinct from 'array'
    or jsonb_array_length(v_body->'samples') + jsonb_array_length(v_body->'deletions') > 128
    or (not v_history and (jsonb_typeof(v_body->'anchor_after') is distinct from 'string' or char_length(v_body->>'anchor_after') not between 1 and 2048
      or jsonb_typeof(v_body->'anchor_before') not in ('string','null')))
    or (v_history and (v_body ? 'anchor_after' or v_body ? 'anchor_before' or jsonb_typeof(v_body->'history') is distinct from 'object'
      or exists (select 1 from jsonb_object_keys(v_body->'history') k where k not in ('kind','cursor'))
      or coalesce((v_body->'history'->>'kind') = any(v_signals), false) is false
      or jsonb_typeof(v_body->'history'->'cursor') is distinct from 'string' or char_length(v_body->'history'->>'cursor') not between 1 and 512))
    or not exists (select 1 from pg_timezone_names where name = v_body->>'timezone') then return '{"error":"invalid_request"}'; end if;
  -- The anchor is an opaque compare-and-set cursor. A null anchor is always a resync; samples are idempotent.
  if not v_history and jsonb_typeof(v_body->'anchor_before') = 'string' then
    select anchor into v_anchor from waldo.health_anchors where owner_id = v_owner and source = v_source;
    if v_anchor is distinct from (v_body->>'anchor_before') then return '{"error":"anchor_conflict"}'; end if;
  end if;
  for v_change, v_index in select value, ordinality - 1 from jsonb_array_elements(v_body->'samples') with ordinality loop
    v_unit := null; v_signal := null;
    if v_per_sample and jsonb_typeof(v_change) = 'object' and v_change ? 'rejected' then
      -- The Worker's own rejection. Anything but its exact shape is a fault on our side, so the whole batch is refused.
      if coalesce(v_change->>'rejected' in ('invalid_sample','unsupported_signal'), false) is false or (v_change - 'rejected' - 'signal') <> '{}'::jsonb
        or coalesce(v_change->'signal' = 'null'::jsonb or v_change->>'signal' = any(v_signals), false) is false then raise exception 'invalid worker rejection' using errcode = '22023'; end if;
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('change','sample','index',v_index,'signal',v_change->'signal','reason',v_change->>'rejected'));
      continue;
    end if;
    begin
      v_signal := v_change->>'signal'; v_sample_id := v_change->>'sample_id';
      select r.unit, r.lo, r.hi, r.windowed into v_unit, v_lo, v_hi, v_windowed from (values
        ('sleep_duration','minutes',0,1440,false), ('sleep_efficiency','ratio',0,1,false), ('sleep_midpoint','local_minute',0,1439.999,false),
        ('overnight_hrv','milliseconds',0.000001,1000,false), ('resting_heart_rate','beats_per_minute',0.000001,300,false),
        ('daylight_duration','minutes',0,60,true), ('movement_duration','minutes',0,60,true), ('heart_rate_window','beats_per_minute',0.000001,300,true),
        ('hrv_window','milliseconds',0.000001,1000,true), ('spo2','percent',50,100,false), ('respiratory_rate','breaths_per_minute',4,80,false),
        ('steps_window','count',0,300000,true), ('active_energy_window','kilocalories',0,30000,true), ('workout','minutes',0,1440,false),
        ('wrist_temperature','celsius',-5,42,false), ('walking_heart_rate_average','beats_per_minute',0.000001,300,false), ('vo2_max','ml_per_kg_min',10,90,false),
        ('heart_rate_recovery','beats_per_minute',0,120,false), ('mindful_duration','minutes',0,1440,false),
        ('body_mass','kilograms',20,400,false), ('body_fat_percentage','percent',2,75,false), ('lean_body_mass','kilograms',10,250,false), ('stand_hour','count',0,1,true),
        ('nutrition','kilocalories',0,10000,false),
        ('heart_rate_bins_window','seconds',1,3600,true)
      ) r(signal, unit, lo, hi, windowed) where r.signal = v_signal;
      if v_unit is null or v_sample_id is null or v_sample_id !~ '^[A-Za-z0-9._:-]{1,128}$'
        or (v_change->>'revision') is null or (v_change->>'revision') !~ '^[0-9]{1,15}$'
        or jsonb_typeof(v_change->'value') is distinct from 'number' or v_change->>'unit' is distinct from v_unit
        or (v_change->>'utc_offset_minutes') is null or (v_change->>'utc_offset_minutes') !~ '^-?[0-9]{1,3}$' then raise exception 'invalid health sample' using errcode = '22023'; end if;
      v_revision := (v_change->>'revision')::bigint; v_value := (v_change->>'value')::numeric; v_offset := (v_change->>'utc_offset_minutes')::integer;
      v_day := (v_change->>'day')::date; v_start := (v_change->>'start_at')::timestamptz; v_end := (v_change->>'end_at')::timestamptz;
      if v_day is null or v_start is null or v_end is null or not isfinite(v_day) or not isfinite(v_start) or not isfinite(v_end) then raise exception 'invalid health sample' using errcode = '22023'; end if;
      v_local_start := ((v_start at time zone 'UTC') + make_interval(mins => v_offset))::date; v_local_end := ((v_end at time zone 'UTC') + make_interval(mins => v_offset))::date;
      -- A window is one local hour dated by its start and may still be running; a point record or a sleep session is over.
      if v_value not between v_lo and v_hi or v_offset not between -840 and 840 or v_start > v_end or v_revision > v_now_epoch + 300
        or (v_windowed and v_start > now() + interval '5 minutes') or (not v_windowed and v_end > now() + interval '5 minutes')
        or (v_windowed and v_day <> v_local_start) or (not v_windowed and v_day not in (v_local_start, v_local_end))
        or (v_windowed and (v_end - v_start <> interval '1 hour' or mod((extract(epoch from v_start)::bigint + v_offset * 60), 3600) <> 0))
        or (v_signal in ('overnight_hrv','hrv_window') and coalesce(v_change->>'method','') not in ('rmssd','sdnn'))
        -- A temperature's scale is its method's: an absolute night is 25 to 42 degrees, a delta against the platform's own
        -- baseline is -5 to 5, so a Fahrenheit value or a delta labelled absolute is caught.
        or (v_signal = 'wrist_temperature' and not coalesce((v_change->>'method' = 'absolute' and v_value between 25 and 42) or (v_change->>'method' = 'baseline_delta' and v_value between -5 and 5), false))
        -- An hour stood or did not: 0 or 1, never a fraction.
        or (v_signal = 'stand_hour' and v_value not in (0, 1))
        -- A food entry's grams are each a number from 0 to 1000 and its meal one of five words; nothing else, a food's name
        -- included, is stored with it.
        or (v_signal = 'nutrition' and (
          exists (select 1 from jsonb_object_keys(v_change) k where k not in ('sample_id','revision','signal','unit','value','day','start_at','end_at','utc_offset_minutes','origin','protein_g','carbohydrate_g','fat_g','meal'))
          or exists (select 1 from unnest(array['protein_g','carbohydrate_g','fat_g']) k where v_change ? k and (jsonb_typeof(v_change->k) is distinct from 'number' or (v_change->>k)::numeric not between 0 and 1000))
          or (v_change ? 'meal' and coalesce(v_change->>'meal' not in ('breakfast','lunch','dinner','snack','unknown'), true))))
        -- An hour's heart-rate bins: whole seconds in two arrays of one length on the 5 bpm grid, adding up to the covered seconds.
        or (v_signal = 'heart_rate_bins_window' and not waldo.health_bins_valid(v_change))
      then raise exception 'invalid health sample' using errcode = '22023'; end if;
    exception when data_exception then
      if not v_per_sample then raise; end if;
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('change','sample','index',v_index,'signal',case when v_unit is null then null else v_signal end,'reason','invalid_sample'));
      continue;
    end;
    if v_end < waldo.health_raw_horizon(v_owner) then v_ignored := v_ignored + 1; continue; end if;
    select * into v_stored from waldo.health_samples where owner_id = v_owner and source = v_source and signal = v_signal and sample_id = v_sample_id;
    if found and v_stored.revision > v_revision then v_ignored := v_ignored + 1; continue; end if;
    if found and v_stored.revision = v_revision then
      -- Where a reading was read from may change without its value changing; only the readings themselves conflict.
      if v_stored.payload is not null and ((v_stored.payload - 'origin') is distinct from (v_change - 'origin')) then
        if not v_per_sample then raise exception 'health sample revision conflict' using errcode = '40001'; end if;
        v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('change','sample','index',v_index,'signal',v_signal,'reason','revision_conflict'));
        continue;
      end if;
      v_ignored := v_ignored + 1; continue;
    end if;
    insert into waldo.health_samples(owner_id, source, signal, sample_id, revision, epoch, day, start_at, end_at, utc_offset_minutes, timezone, payload, deleted_at)
      values (v_owner, v_source, v_signal, v_sample_id, v_revision, v_epoch, v_day, v_start, v_end, v_offset, v_body->>'timezone', v_change, null)
      on conflict (owner_id, source, signal, sample_id) do update set revision = excluded.revision, epoch = excluded.epoch, day = excluded.day, start_at = excluded.start_at,
        end_at = excluded.end_at, utc_offset_minutes = excluded.utc_offset_minutes, timezone = excluded.timezone, payload = excluded.payload, deleted_at = null;
    v_accepted := v_accepted + 1;
  end loop;
  for v_change, v_index in select value, ordinality - 1 from jsonb_array_elements(v_body->'deletions') with ordinality loop
    v_signal := null;
    if v_per_sample and jsonb_typeof(v_change) = 'object' and v_change ? 'rejected' then
      if coalesce(v_change->>'rejected' in ('invalid_sample','unsupported_signal'), false) is false or (v_change - 'rejected' - 'signal') <> '{}'::jsonb
        or coalesce(v_change->'signal' = 'null'::jsonb or v_change->>'signal' = any(v_signals), false) is false then raise exception 'invalid worker rejection' using errcode = '22023'; end if;
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('change','deletion','index',v_index,'signal',v_change->'signal','reason',v_change->>'rejected'));
      continue;
    end if;
    begin
      v_signal := v_change->>'signal'; v_sample_id := v_change->>'sample_id';
      if v_signal is null or v_signal <> all(v_signals)
        or v_sample_id is null or v_sample_id !~ '^[A-Za-z0-9._:-]{1,128}$' or (v_change->>'revision') is null or (v_change->>'revision') !~ '^[0-9]{1,15}$'
        or (v_change->>'revision')::bigint > v_now_epoch + 300 then raise exception 'invalid health deletion' using errcode = '22023'; end if;
      v_revision := (v_change->>'revision')::bigint;
    exception when data_exception then
      if not v_per_sample then raise; end if;
      v_rejected := v_rejected || jsonb_build_array(jsonb_build_object('change','deletion','index',v_index,'signal',case when v_signal = any(v_signals) then v_signal end,'reason','invalid_sample'));
      continue;
    end;
    select * into v_stored from waldo.health_samples where owner_id = v_owner and source = v_source and signal = v_signal and sample_id = v_sample_id;
    if found and v_stored.revision > v_revision then v_ignored := v_ignored + 1; continue; end if;
    if found and v_stored.payload is null then
      -- A newer deletion of a deleted reading raises the tombstone, so an older late reading cannot come back.
      if v_stored.revision < v_revision then
        update waldo.health_samples set revision = v_revision, epoch = v_epoch where owner_id = v_owner and source = v_source and signal = v_signal and sample_id = v_sample_id;
      end if;
      v_ignored := v_ignored + 1; continue;
    end if;
    insert into waldo.health_samples(owner_id, source, signal, sample_id, revision, epoch, payload, deleted_at) values (v_owner, v_source, v_signal, v_sample_id, v_revision, v_epoch, null, now())
      on conflict (owner_id, source, signal, sample_id) do update set revision = excluded.revision, epoch = excluded.epoch, day = null, start_at = null, end_at = null, utc_offset_minutes = null, timezone = null, payload = null, deleted_at = now();
    v_deleted := v_deleted + 1;
  end loop;
  if v_history then
    insert into waldo.health_history_kinds(owner_id, source, kind, cursor, chunks, samples) values (v_owner, v_source, v_body->'history'->>'kind', v_body->'history'->>'cursor', 1, v_accepted)
      on conflict (owner_id, source, kind) do update set cursor = excluded.cursor, chunks = waldo.health_history_kinds.chunks + 1,
        samples = waldo.health_history_kinds.samples + excluded.samples, updated_at = now();
    v_result := jsonb_build_object('request_id', v_id, 'source', v_source, 'consent_epoch', v_epoch, 'accepted', v_accepted, 'deleted', v_deleted, 'ignored', v_ignored, 'cursor', v_body->'history'->>'cursor', 'replayed', false);
  else
    insert into waldo.health_anchors(owner_id, source, epoch, anchor) values (v_owner, v_source, v_epoch, v_body->>'anchor_after')
      on conflict (owner_id, source) do update set epoch = excluded.epoch, anchor = excluded.anchor;
    v_result := jsonb_build_object('request_id', v_id, 'source', v_source, 'consent_epoch', v_epoch, 'accepted', v_accepted, 'deleted', v_deleted, 'ignored', v_ignored, 'anchor_after', v_body->>'anchor_after', 'replayed', false);
  end if;
  if v_per_sample then v_result := v_result || jsonb_build_object('rejected', v_rejected); end if;
  insert into waldo.health_requests(owner_id, request_id, operation, payload_digest, response) values (v_owner, v_id, 'ingest', md5(p_payload), v_result);
  return v_result;
exception
  when data_exception then return '{"error":"invalid_request"}';
  when serialization_failure then return '{"error":"sample_conflict"}';
end $$;

create or replace function waldo.health_retention_apply(p_owner uuid, p_auth uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_raw integer; v_requests integer; v_context integer; v_cut date := (now() at time zone 'UTC')::date - 733;
begin
  delete from waldo.health_samples where owner_id = p_owner
    and ((payload is not null and end_at < waldo.health_raw_horizon(p_owner)) or (payload is null and deleted_at < now() - interval '90 days'));
  get diagnostics v_raw = row_count;
  delete from waldo.health_requests where owner_id = p_owner and created_at < now() - interval '90 days';
  get diagnostics v_requests = row_count;
  delete from public.health_context_daily where user_id = p_auth and day < v_cut;
  get diagnostics v_context = row_count;
  delete from waldo.health_context_basis where owner_id = p_owner and day < v_cut;
  delete from waldo.health_ingest_refusals where owner_id = p_owner and day < (now() at time zone 'UTC')::date - 30;
  delete from waldo.health_medication_doses where owner_id = p_owner and due_at < now() - interval '90 days';
  delete from waldo.screen_time_days where owner_id = p_owner and day < (now() at time zone 'UTC')::date - 90;
  delete from waldo.screen_time_requests where owner_id = p_owner and created_at < now() - interval '90 days';
  delete from waldo.device_place_latest where owner_id = p_owner and timezone_observed_at < now() - interval '30 days';
  update waldo.device_place_latest set place = null, place_observed_at = null where owner_id = p_owner and place_observed_at < now() - interval '30 days';
  delete from waldo.device_context_requests where owner_id = p_owner
    and created_at < now() - case when operation = 'place_ingest' then interval '7 days' else interval '90 days' end;
  return jsonb_build_object('raw_deleted', v_raw, 'requests_deleted', v_requests, 'context_deleted', v_context);
end $$;

create or replace function waldo.health_retention_sweep(p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_body jsonb; v_limit integer; v_owner record; v_n integer := 0; v_more boolean := false; v_one jsonb;
  v_raw integer := 0; v_requests integer := 0; v_context integer := 0;
begin
  if p_payload is null or waldo.router_signed('health.retention_sweep.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k <> 'limit')
    or jsonb_typeof(v_body->'limit') is distinct from 'number' or (v_body->>'limit') !~ '^[0-9]{1,3}$'
    or (v_body->>'limit')::integer not between 1 and 200 then return '{"error":"invalid_request"}'; end if;
  v_limit := (v_body->>'limit')::integer;
  for v_owner in
    select o.id, o.auth_user_id from waldo.owners o
    where exists (select 1 from waldo.health_samples s where s.owner_id = o.id
        and ((s.payload is not null and s.end_at < waldo.health_raw_horizon(o.id)) or (s.payload is null and s.deleted_at < now() - interval '90 days')))
      or exists (select 1 from waldo.health_requests r where r.owner_id = o.id and r.created_at < now() - interval '90 days')
      or exists (select 1 from public.health_context_daily d where d.user_id = o.auth_user_id and d.day < (now() at time zone 'UTC')::date - 733)
      or exists (select 1 from waldo.health_context_basis b where b.owner_id = o.id and b.day < (now() at time zone 'UTC')::date - 733)
      or exists (select 1 from waldo.health_ingest_refusals f where f.owner_id = o.id and f.day < (now() at time zone 'UTC')::date - 30)
      or exists (select 1 from waldo.health_medication_doses m where m.owner_id = o.id and m.due_at < now() - interval '90 days')
      or exists (select 1 from waldo.screen_time_days t where t.owner_id = o.id and t.day < (now() at time zone 'UTC')::date - 90)
      or exists (select 1 from waldo.screen_time_requests q where q.owner_id = o.id and q.created_at < now() - interval '90 days')
      or exists (select 1 from waldo.device_place_latest p where p.owner_id = o.id and p.place_observed_at < now() - interval '30 days')
      or exists (select 1 from waldo.device_place_latest p where p.owner_id = o.id and p.timezone_observed_at < now() - interval '30 days')
      or exists (select 1 from waldo.device_context_requests c where c.owner_id = o.id
        and c.created_at < now() - case when c.operation = 'place_ingest' then interval '7 days' else interval '90 days' end)
    order by o.id limit v_limit + 1 for update of o skip locked
  loop
    if v_n = v_limit then v_more := true; exit; end if;
    v_one := waldo.health_retention_apply(v_owner.id, v_owner.auth_user_id);
    v_n := v_n + 1;
    v_raw := v_raw + (v_one->>'raw_deleted')::integer;
    v_requests := v_requests + (v_one->>'requests_deleted')::integer;
    v_context := v_context + (v_one->>'context_deleted')::integer;
  end loop;
  return jsonb_build_object('owners', v_n, 'more', v_more, 'raw_deleted', v_raw, 'requests_deleted', v_requests, 'context_deleted', v_context);
end $$;
