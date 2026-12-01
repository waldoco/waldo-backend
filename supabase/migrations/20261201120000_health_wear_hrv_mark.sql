-- Health contract revision 19 (the night's RMSSD from Waldo's own watch app). Nothing is stored differently.
-- - waldo.health_series_read is re-created whole from its last definition (20261116110200, passive load). A Health Connect
--   reading whose stored origin names read_api wear_sensor and Waldo's package com.heywaldo.app, on an overnight RMSSD reading, is returned
--   with waldo_wear: true, beside samsung_writer, and nothing else of the origin, so no package name leaves the database. The
--   producer decides what the mark is worth; the mark lands on no other source, signal, method, read API or package.
--   Its signature, security definer, search_path, grants, 31-day window, row cap and truncated flag are unchanged.
-- - waldo.health_daily_read (from 20261129100000) and waldo.health_aggregate (from 20261201010000) are re-created whole with one
--   added condition each: a reading whose stored origin names read_api wear_sensor is left out. Both fold a source's readings per
--   day with no mark, so a watch reading would reach query_health whatever HEALTH_WEAR_HRV says, and the watch's readings, stored
--   under health_connect, would add to Health Connect's own on the same day. Nothing else in either changes.
-- Rollback: supabase/rollback/20261201120000_health_wear_hrv_mark.down.sql.
create or replace function waldo.health_series_read(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid; v_body jsonb; v_from date; v_to date; v_signals text[];
  v_all constant text[] := array['sleep_duration','sleep_efficiency','sleep_midpoint','overnight_hrv','resting_heart_rate','daylight_duration','movement_duration','heart_rate_window','hrv_window','spo2','respiratory_rate','steps_window','active_energy_window','workout',
    'wrist_temperature','walking_heart_rate_average','vo2_max','heart_rate_recovery','mindful_duration',
    'body_mass','body_fat_percentage','lean_body_mass','stand_hour','nutrition','heart_rate_bins_window'];
  v_cap constant integer := 8000;
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.series_read.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 1024 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('from','to','signals')) then return '{"error":"invalid_request"}'; end if;
  if jsonb_typeof(v_body->'from') is distinct from 'string' or (v_body->>'from') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or jsonb_typeof(v_body->'to') is distinct from 'string' or (v_body->>'to') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return '{"error":"invalid_request"}'; end if;
  v_from := (v_body->>'from')::date; v_to := (v_body->>'to')::date;
  if v_to < v_from or v_to - v_from > 30 then return '{"error":"invalid_request"}'; end if;
  if v_body ? 'signals' then
    if jsonb_typeof(v_body->'signals') is distinct from 'array' or jsonb_array_length(v_body->'signals') not between 1 and cardinality(v_all)
      or exists (select 1 from jsonb_array_elements(v_body->'signals') s where jsonb_typeof(s) is distinct from 'string' or not ((s #>> '{}') = any (v_all))) then return '{"error":"invalid_request"}'; end if;
    select array_agg(distinct s #>> '{}') into v_signals from jsonb_array_elements(v_body->'signals') s;
  else
    v_signals := v_all;
  end if;
  -- One statement, one snapshot: the consent each source holds and the readings it returned cannot disagree.
  return (
    with live as (
      select s.source, s.epoch from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
      where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null
    ), picked as (
      select l.source, h.signal, h.sample_id, h.day, h.start_at, h.end_at, h.utc_offset_minutes, h.timezone, h.payload,
        row_number() over (partition by l.source order by h.day desc, h.start_at desc, h.signal, h.sample_id) as n
      from live l join waldo.health_samples h on h.owner_id = v_owner and h.source = l.source
      where h.payload is not null and h.day between v_from and v_to and h.signal = any (v_signals)
    )
    select jsonb_build_object(
      'access', case
        when exists (select 1 from live) then 'granted'
        when exists (select 1 from waldo.health_consents c where c.owner_id = v_owner and c.purpose = 'storage_compute') then 'consent_withdrawn'
        else 'consent_required' end,
      'read_at', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'sources', coalesce((select jsonb_agg(jsonb_build_object(
          'source', l.source, 'consent_epoch', l.epoch,
          'truncated', exists (select 1 from picked p where p.source = l.source and p.n > v_cap),
          'samples', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
              'signal', p.signal, 'day', p.day,
              'start_at', to_char(p.start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'end_at', to_char(p.end_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'utc_offset_minutes', p.utc_offset_minutes, 'timezone', p.timezone,
              'value', p.payload->'value', 'method', p.payload->'method', 'activity', p.payload->'activity',
              'samsung_writer', case when (p.payload #>> '{origin,source_package_name}') = 'com.sec.android.app.shealth' then true end,
              'waldo_wear', case when p.source = 'health_connect' and p.signal = 'overnight_hrv' and (p.payload->>'method') = 'rmssd'
                and (p.payload #>> '{origin,read_api}') = 'wear_sensor' and (p.payload #>> '{origin,source_package_name}') = 'com.heywaldo.app' then true end,
              'stages', case when p.signal = 'sleep_duration' then p.payload->'stages' end,
              'max', case when p.signal = 'heart_rate_window' then p.payload->'max' end,
              'bins', case when p.signal = 'heart_rate_bins_window' then jsonb_build_object('from_bpm', p.payload->'from_bpm', 'outside_workouts', p.payload->'outside_workouts', 'in_workouts', p.payload->'in_workouts') end,
              'workout', case when p.signal = 'workout' then nullif(jsonb_strip_nulls(jsonb_build_object(
                'energy_kcal', p.payload->'energy_kcal', 'distance_m', p.payload->'distance_m', 'elevation_gain_m', p.payload->'elevation_gain_m',
                'avg_hr_bpm', p.payload->'avg_hr_bpm', 'max_hr_bpm', p.payload->'max_hr_bpm', 'hr_zones', p.payload->'hr_zones', 'effort', p.payload->'effort',
                'running', p.payload->'running', 'cycling', p.payload->'cycling', 'swimming', p.payload->'swimming')), '{}'::jsonb) end,
              'nutrition', case when p.signal = 'nutrition' then nullif(jsonb_strip_nulls(jsonb_build_object(
                'protein_g', p.payload->'protein_g', 'carbohydrate_g', p.payload->'carbohydrate_g', 'fat_g', p.payload->'fat_g', 'meal', p.payload->'meal')), '{}'::jsonb) end)) order by p.day, p.start_at, p.signal, p.sample_id)
            from picked p where p.source = l.source and p.n <= v_cap), '[]'::jsonb)) order by l.source) from live l), '[]'::jsonb))
  );
exception
  when data_exception then return '{"error":"invalid_request"}';
end $$;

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
        and (h.payload #>> '{origin,read_api}') is distinct from 'wear_sensor'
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

create or replace function waldo.health_aggregate(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid; v_body jsonb; v_from date; v_to date; v_metric text; v_method text; v_grain text; v_stats text[];
  v_other text; v_other_method text; v_lag integer; v_buckets jsonb; v_trend jsonb; v_compare jsonb; v_access text;
  v_all constant text[] := array['sleep_duration','sleep_efficiency','sleep_midpoint','overnight_hrv','resting_heart_rate','daylight_duration','movement_duration','heart_rate_window','hrv_window','spo2','respiratory_rate','steps_window','active_energy_window','workout',
    'wrist_temperature','walking_heart_rate_average','vo2_max','heart_rate_recovery','mindful_duration','body_mass','body_fat_percentage','lean_body_mass','stand_hour','nutrition'];
  v_summed constant text[] := array['steps_window','active_energy_window','daylight_duration','movement_duration','mindful_duration','workout','stand_hour','nutrition'];
  v_newest constant text[] := array['sleep_duration','sleep_midpoint','sleep_efficiency','overnight_hrv','resting_heart_rate','wrist_temperature','walking_heart_rate_average','vo2_max','body_mass','body_fat_percentage','lean_body_mass'];
  v_methoded constant text[] := array['overnight_hrv','hrv_window','wrist_temperature'];
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('health.aggregate.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 1024 then return '{"error":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('metric','method','from','to','grain','stats','compare'))
    or coalesce((v_body->>'metric') = any (v_all), false) is false
    or jsonb_typeof(v_body->'from') is distinct from 'string' or (v_body->>'from') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or jsonb_typeof(v_body->'to') is distinct from 'string' or (v_body->>'to') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or coalesce((v_body->>'grain') in ('day','week','month','dow','hour'), false) is false
    or jsonb_typeof(v_body->'stats') is distinct from 'array' or jsonb_array_length(v_body->'stats') not between 1 and 6
    or exists (select 1 from jsonb_array_elements(v_body->'stats') s where coalesce((s #>> '{}') in ('mean','median','p10','p90','count','trend'), false) is false)
    then return '{"error":"invalid_request"}'; end if;
  v_metric := v_body->>'metric'; v_method := v_body->>'method'; v_grain := v_body->>'grain';
  v_from := (v_body->>'from')::date; v_to := (v_body->>'to')::date;
  select array_agg(distinct s #>> '{}') into v_stats from jsonb_array_elements(v_body->'stats') s;
  if v_to < v_from or v_from < date '1970-01-01' or v_to > (now() at time zone 'UTC')::date + 1 or (v_grain = 'day' and v_to - v_from > 399)
    or ((v_metric = any (v_methoded)) <> (v_method is not null)) or (v_method is not null and v_method not in ('rmssd','sdnn','absolute','baseline_delta'))
    then return '{"error":"invalid_request"}'; end if;
  if v_body ? 'compare' then
    if jsonb_typeof(v_body->'compare') is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body->'compare') k where k not in ('metric','method','lag_days'))
      or coalesce((v_body->'compare'->>'metric') = any (v_all), false) is false
      or jsonb_typeof(v_body->'compare'->'lag_days') is distinct from 'number' or (v_body->'compare'->>'lag_days') !~ '^-?[0-9]{1,2}$'
      or abs((v_body->'compare'->>'lag_days')::integer) > 30 then return '{"error":"invalid_request"}'; end if;
    v_other := v_body->'compare'->>'metric'; v_other_method := v_body->'compare'->>'method'; v_lag := (v_body->'compare'->>'lag_days')::integer;
    if ((v_other = any (v_methoded)) <> (v_other_method is not null)) or (v_other_method is not null and v_other_method not in ('rmssd','sdnn','absolute','baseline_delta')) then return '{"error":"invalid_request"}'; end if;
  end if;

  if v_metric = 'sleep_midpoint' and v_grain <> 'day' then
    return '{"error":"invalid_request","reason":"sleep_midpoint_by_day_only"}';
  end if;
  -- One statement, no temporary tables: the live sources, each side's day values ('a' the metric, 'b' the comparison) as
  -- newest, the larger source's sum, or the mean; then the buckets, the trend and the comparison from them.
  with live as (
    select s.source from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
    where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null and exists (select 1 from waldo.health_scopes m join waldo.health_consents mc on mc.id = m.consent_id
        where m.owner_id = v_owner and m.source = s.source and m.purpose = 'model_processing' and mc.withdrawn_at is null)
  ), per as (
    select m.role, m.metric, h.source, h.day, sum((h.payload->>'value')::double precision) as total, avg((h.payload->>'value')::double precision) as mean,
      (array_agg((h.payload->>'value')::double precision order by h.end_at desc, h.sample_id desc))[1] as newest, max(h.end_at) as newest_at
    from (values ('a', v_metric, v_method), ('b', v_other, v_other_method)) m(role, metric, method)
    join waldo.health_samples h on h.owner_id = v_owner and h.signal = m.metric
    join live l on l.source = h.source
    where m.metric is not null and h.payload is not null and jsonb_typeof(h.payload->'value') = 'number'
      and (h.payload #>> '{origin,read_api}') is distinct from 'wear_sensor'
      and h.day between v_from - 31 and v_to + 31 and (m.method is null or h.payload->>'method' = m.method)
    group by m.role, m.metric, h.source, h.day
  ), days as (
    select role, day, case when metric = any (v_newest) then (array_agg(newest order by newest_at desc))[1] when metric = any (v_summed) then max(total) else avg(mean) end as value
    from per group by role, metric, day
  ), points as (
    select case v_grain when 'day' then d.day::text when 'week' then date_trunc('week', d.day)::date::text when 'month' then date_trunc('month', d.day)::date::text else extract(isodow from d.day)::int::text end as key, d.value
    from days d where d.role = 'a' and d.day between v_from and v_to and v_grain <> 'hour'
    union all
    select extract(hour from (h.start_at at time zone 'UTC') + make_interval(mins => h.utc_offset_minutes))::int::text, (h.payload->>'value')::double precision
    from waldo.health_samples h join live l on l.source = h.source
    where v_grain = 'hour' and h.owner_id = v_owner and h.signal = v_metric and h.payload is not null and jsonb_typeof(h.payload->'value') = 'number'
      and (h.payload #>> '{origin,read_api}') is distinct from 'wear_sensor'
      and h.day between v_from and v_to and (v_method is null or h.payload->>'method' = v_method)
  ), buckets as (
    select key, count(*) as n, avg(value) as mean, percentile_cont(0.5) within group (order by value) as median,
      percentile_cont(0.1) within group (order by value) as p10, percentile_cont(0.9) within group (order by value) as p90
    from points group by key
  )
  select
    case when exists (select 1 from live) then 'granted'
      when exists (select 1 from waldo.health_consents c where c.owner_id = v_owner and c.purpose = 'storage_compute') then 'consent_withdrawn' else 'consent_required' end,
    (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('key', key, 'n', n,
        'mean', case when 'mean' = any (v_stats) then mean end, 'median', case when 'median' = any (v_stats) then median end,
        'p10', case when 'p10' = any (v_stats) then p10 end, 'p90', case when 'p90' = any (v_stats) then p90 end))
      order by case when v_grain in ('dow','hour') then lpad(key, 2, '0') else key end), '[]'::jsonb) from buckets),
    case when 'trend' = any (v_stats) then (select jsonb_build_object('slope_per_day', regr_slope(d.value, (d.day - v_from)::double precision), 'n', count(*))
      from days d where d.role = 'a' and d.day between v_from and v_to) end,
    case when v_other is not null then (select jsonb_build_object('metric', v_other, 'lag_days', v_lag, 'r', corr(a.value, b.value), 'n', count(*))
      from days a join days b on b.role = 'b' and b.day = a.day + v_lag where a.role = 'a' and a.day between v_from and v_to) end
  into v_access, v_buckets, v_trend, v_compare;
  return jsonb_strip_nulls(jsonb_build_object('access', v_access, 'metric', v_metric, 'grain', v_grain, 'from', v_from, 'to', v_to,
    'buckets', v_buckets, 'trend', v_trend, 'compare', v_compare));
exception
  when data_exception then return '{"error":"invalid_request"}';
end $$;

revoke all on function waldo.health_aggregate(text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function waldo.health_aggregate(text, text, bigint, text) to anon;
