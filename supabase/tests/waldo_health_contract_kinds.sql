begin;
create extension if not exists pgtap with schema extensions;
select plan(5);

-- After every migration, each reading kind and source the health contract declares (packages/contracts/src/app/health-ingest.ts,
-- healthSignalV1Schema and healthSourceV1Schema) is still taken by the samples table's checks, the ingest function and the
-- series read. The lists below are the contract's; packages/runtime/test/health-contract-kinds-conformance.test.ts fails until
-- they are regenerated whenever the contract grows. A migration that re-creates one of these from an older copy fails here.
create function pg_temp.missing(p_def text, p_kinds text[]) returns text[] language sql as $$
  select coalesce(array_agg(k order by k), '{}'::text[]) from unnest(p_kinds) k where position(quote_literal(k) in p_def) = 0
$$;
create function pg_temp.check_def(p_name text) returns text language sql as $$
  select pg_get_constraintdef(c.oid) from pg_constraint c where c.conrelid = 'waldo.health_samples'::regclass and c.conname = p_name
$$;
create function pg_temp.kinds() returns table (v_signals text[], v_sources text[]) language plpgsql as $$
declare
  v_signals constant text[] := array['sleep_duration','sleep_efficiency','sleep_midpoint','overnight_hrv','resting_heart_rate','daylight_duration','movement_duration','heart_rate_window','hrv_window','spo2','respiratory_rate','steps_window','active_energy_window','workout','wrist_temperature','walking_heart_rate_average','vo2_max','heart_rate_recovery','mindful_duration','body_mass','body_fat_percentage','lean_body_mass','stand_hour','nutrition','heart_rate_bins_window','flights_climbed_window','basal_energy_window','total_energy_window','move_time_window','stand_time_window','wheelchair_pushes_window','water_window','caffeine_window','fiber_window','sugar_window','sodium_window','saturated_fat_window','cholesterol_window','alcoholic_drinks_window','walking_speed_window','walking_step_length_window','walking_asymmetry_window','walking_double_support_window','running_speed_window','cycling_speed_window','speed_window','steps_cadence_window','cycling_cadence_window','environmental_audio_window','headphone_audio_window','physical_effort_window','height','body_mass_index','waist_circumference','bone_mass','body_water_mass','basal_metabolic_rate','body_temperature','basal_body_temperature','blood_glucose','atrial_fibrillation_burden','six_minute_walk_distance','walking_steadiness','stair_ascent_speed','stair_descent_speed','breathing_disturbances','uv_exposure','blood_pressure','health_alert','ecg','state_of_mind','workout_route','provider_recovery','provider_day_strain','provider_sleep_need','provider_sleep_performance','provider_sleep_consistency','nap','skin_temperature','max_heart_rate'];
  v_sources constant text[] := array['apple','samsung','health_connect','whoop'];
begin
  return query select v_signals, v_sources;
end $$;

select is(pg_temp.missing(pg_temp.check_def('health_samples_signal_check'), (select v_signals from pg_temp.kinds())), '{}'::text[],
  'the samples table takes every signal the contract declares');
select is(pg_temp.missing(pg_temp.check_def('health_samples_source_check'), (select v_sources from pg_temp.kinds())), '{}'::text[],
  'the samples table takes every source the contract declares');
select is(pg_temp.missing(pg_get_functiondef('waldo.health_ingest(text,text,bigint,text)'::regprocedure), (select v_signals from pg_temp.kinds())), '{}'::text[],
  'health_ingest names every signal the contract declares');
select is(pg_temp.missing(pg_get_functiondef('waldo.health_ingest(text,text,bigint,text)'::regprocedure), (select v_sources from pg_temp.kinds())), '{}'::text[],
  'health_ingest names every source the contract declares');
select is(pg_temp.missing(pg_get_functiondef('waldo.health_series_read(text,text,bigint,text)'::regprocedure), (select v_signals from pg_temp.kinds())), '{}'::text[],
  'health_series_read names every signal the contract declares');

select * from finish();
rollback;
