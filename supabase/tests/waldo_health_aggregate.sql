begin;
create extension if not exists pgtap with schema extensions;
select plan(30);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- The aggregation read for the query tool: buckets of day values, a trend and a lagged comparison, aggregates only, under
-- a live storage consent. Synthetic owners and readings throughout.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.grant_body(rid text,source text,purpose text default 'storage_compute') returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source',source,'purpose',purpose,'version',2,'expected_epoch',0,'age_attested_18_plus',true) $$;
-- A reading on a fixed day (2026-11-02 is a Monday) at a local hour.
create function pg_temp.at(source text,signal text,id text,day date,hour int,value numeric,method text default null) returns void language sql as $$
  insert into waldo.health_samples(owner_id,source,signal,sample_id,revision,epoch,day,start_at,end_at,utc_offset_minutes,payload)
  values ('e4000000-0000-0000-0000-0000000000e4',source,signal,id,1,1,day,day + make_interval(hours => hour),day + make_interval(hours => hour + 1),0,
    jsonb_strip_nulls(jsonb_build_object('value',value,'method',method))) $$;
create function pg_temp.q(extra jsonb) returns jsonb language sql as $$
  select pg_temp.h('aggregate','agg-owner',jsonb_build_object('from','2026-11-02','to','2026-11-15','grain','day','stats',jsonb_build_array('mean')) || extra) $$;

insert into auth.users(id,email) values ('e1000000-0000-0000-0000-0000000000e1','agg@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('e4000000-0000-0000-0000-0000000000e4','e1000000-0000-0000-0000-0000000000e1','agg-owner','agg@example.invalid');

select ok(has_function_privilege('anon','waldo.health_aggregate(text,text,bigint,text)','execute') and not has_function_privilege('authenticated','waldo.health_aggregate(text,text,bigint,text)','execute'),'the Worker reaches it; a signed-in client cannot');
select throws_ok($$ select waldo.health_aggregate('agg-owner','{}',extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned call is refused');
select is(pg_temp.q('{"metric":"steps_window"}')->>'access','consent_required','without consent nothing is read');
select is(pg_temp.h('consent_grant','agg-owner',pg_temp.grant_body('agg-grant-apple','apple'))->'consent'->>'status','granted','apple storage granted');
select is(pg_temp.h('consent_grant','agg-owner',pg_temp.grant_body('agg-grant-samsung','samsung'))->'consent'->>'status','granted','samsung storage granted');
select is(pg_temp.h('consent_grant','agg-owner',pg_temp.grant_body('agg-model-apple1','apple','model_processing'))->'consent'->>'status','granted','apple model use granted; samsung stays storage only');
select is(pg_temp.h('consent_grant','agg-owner',pg_temp.grant_body('agg-model-samsung','samsung','model_processing'))->'consent'->>'status','granted','samsung model use granted for the shared-day cases');

-- Steps: two windows on Monday from the phone (sum 3000), the watch's 2500 the same day (the larger sum counts, never 5500);
-- 1000 on Tuesday; 4000 on the next Monday.
select pg_temp.at('apple','steps_window','s1','2026-11-02',8,1000), pg_temp.at('apple','steps_window','s2','2026-11-02',9,2000),
  pg_temp.at('samsung','steps_window','w1','2026-11-02',8,2500), pg_temp.at('apple','steps_window','s3','2026-11-03',8,1000),
  pg_temp.at('apple','steps_window','s4','2026-11-09',8,4000);
select is(pg_temp.q('{"metric":"steps_window"}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-02','n',1,'mean',3000),jsonb_build_object('key','2026-11-03','n',1,'mean',1000),jsonb_build_object('key','2026-11-09','n',1,'mean',4000)),'a day sums its windows per source and takes the larger source, never both');
select is(pg_temp.q('{"metric":"steps_window","grain":"week","stats":["mean","count"]}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-02','n',2,'mean',2000),jsonb_build_object('key','2026-11-09','n',1,'mean',4000)),'weeks bucket the day values');
select is((select jsonb_build_array(b->'key', b->'n', round((b->>'mean')::numeric, 2)) from jsonb_array_elements(pg_temp.q('{"metric":"steps_window","grain":"month","stats":["mean","count"]}')->'buckets') b),jsonb_build_array('2026-11-01',3,2666.67),'months bucket the day values, keyed by the first of the month');
select ok(pg_temp.q('{"metric":"steps_window","grain":"month","from":"1990-01-01","to":"2026-11-15"}') ? 'buckets','a month grain takes the whole history in one call');
select is(pg_temp.q('{"metric":"steps_window","grain":"dow","stats":["median","p10","p90"]}')->'buckets'->0,jsonb_build_object('key','1','n',2,'median',3500,'p10',3100,'p90',3900),'day of week with median and percentiles');
select is(pg_temp.q('{"metric":"steps_window","grain":"hour"}')->'buckets'->0,jsonb_build_object('key','8','n',4,'mean',2125),'the hour grain folds readings by local start hour');
select is(round((pg_temp.q('{"metric":"steps_window","stats":["trend"]}')->'trend'->>'slope_per_day')::numeric,2),round((select regr_slope(v,x) from (values (3000.0,0.0),(1000.0,1.0),(4000.0,7.0)) t(v,x))::numeric,2),'the trend is the slope of day values per day');

-- HRV needs its method; resting heart rate compared with the next day's HRV.
select pg_temp.at('apple','overnight_hrv','h1','2026-11-03',6,40,'rmssd'), pg_temp.at('apple','overnight_hrv','h2','2026-11-04',6,30,'rmssd'), pg_temp.at('apple','overnight_hrv','h3','2026-11-10',6,20,'rmssd');
select pg_temp.at('apple','overnight_hrv','h9','2026-11-04',6,99,'sdnn');
select is(pg_temp.q('{"metric":"overnight_hrv"}')->>'error','invalid_request','HRV without its method is refused, so methods never blend');
select is(pg_temp.q('{"metric":"overnight_hrv","method":"rmssd"}')->'buckets'->1,jsonb_build_object('key','2026-11-04','n',1,'mean',30),'one method only');
select is((pg_temp.q('{"metric":"steps_window","compare":{"metric":"overnight_hrv","method":"rmssd","lag_days":1}}')->'compare')-'r',jsonb_build_object('metric','overnight_hrv','lag_days',1,'n',3),'the comparison pairs each day with the other metric lag days later');
select is(round((pg_temp.q('{"metric":"steps_window","compare":{"metric":"overnight_hrv","method":"rmssd","lag_days":1}}')->'compare'->>'r')::numeric,4),round((select corr(a,b) from (values (3000.0,40.0),(1000.0,30.0),(4000.0,20.0)) t(a,b))::numeric,4),'and answers Pearson r');
select is((select count(*)::int from unnest(array[
    pg_temp.q('{"metric":"steps_window","from":"1960-01-01","grain":"week"}'), pg_temp.q('{"metric":"steps_window","to":"2026-11-01"}'), pg_temp.q('{"metric":"steps_window","grain":"minute"}'),
    pg_temp.q('{"metric":"steps_window","stats":["max"]}'), pg_temp.q('{"metric":"steps_window","compare":{"metric":"spo2","lag_days":40}}'), pg_temp.q('{"metric":"steps_window","rows":true}')]) r where r->>'error' = 'invalid_request'),6,
  'out-of-range windows, unknown grains, stats, lags and keys are refused');
select is((pg_temp.q('{"metric":"overnight_hrv","method":"rmssd","compare":{"metric":"overnight_hrv","method":"sdnn","lag_days":0}}')->'compare')-'r',jsonb_build_object('metric','overnight_hrv','lag_days',0,'n',1),'one metric compared across its two methods keeps each side to its own method');
-- Samsung model use withdrawn: its readings leave model context, Apple's stay.
select pg_temp.h('consent_withdraw','agg-owner',jsonb_build_object('request_id','agg-wd-samsung1','source','samsung','purpose','model_processing','expected_epoch',1));
select is(pg_temp.q('{"metric":"steps_window","grain":"hour"}')->'buckets'->0,jsonb_build_object('key','8','n',3,'mean',2000),'a storage-only source is not read for a model: the watch''s hour-8 reading is gone, Apple''s three stay');
-- Resting heart rate is a newest-reading signal: two readings on one day give the later one, not their mean.
select pg_temp.at('apple','resting_heart_rate','r1','2026-11-05',6,50), pg_temp.at('apple','resting_heart_rate','r2','2026-11-05',20,60);
select is(pg_temp.q('{"metric":"resting_heart_rate"}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-05','n',1,'mean',60)),'a newest-reading signal takes the day''s latest reading, as get_health does');
select ok(pg_temp.q('{"metric":"steps_window","grain":"week","from":"1990-01-01","to":"2026-11-15"}') ? 'buckets','a week, weekday or hour grain takes the whole history in one call');
select is(pg_temp.q('{"metric":"sleep_midpoint","grain":"week"}'),'{"error":"invalid_request","reason":"sleep_midpoint_by_day_only"}'::jsonb,'a sleep midpoint is never averaged across midnight: by day only');
-- Health revision 22 kinds: hourly totals add up, hourly means average, single readings take the newest, and a workout route's
-- coarse points are not queried.
select pg_temp.at('apple','water_window','wa1','2026-11-09',8,300), pg_temp.at('apple','water_window','wa2','2026-11-09',9,450),
  pg_temp.at('apple','walking_speed_window','ws1','2026-11-09',8,1.0), pg_temp.at('apple','walking_speed_window','ws2','2026-11-09',9,2.0),
  pg_temp.at('apple','height','h1','2026-11-09',8,1.77), pg_temp.at('apple','height','h2','2026-11-09',9,1.78),
  pg_temp.at('apple','health_alert','al1','2026-11-09',8,1), pg_temp.at('apple','health_alert','al2','2026-11-09',9,1);
select is(pg_temp.q('{"metric":"water_window"}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-09','n',1,'mean',750)),'an hourly total is the day''s sum');
select is(pg_temp.q('{"metric":"walking_speed_window"}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-09','n',1,'mean',1.5)),'an hourly mean is the day''s mean');
select is(pg_temp.q('{"metric":"height"}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-09','n',1,'mean',1.78)),'a single reading is the day''s newest');
select is(pg_temp.q('{"metric":"health_alert"}')->'buckets',jsonb_build_array(jsonb_build_object('key','2026-11-09','n',1,'mean',2)),'alerts are counted by the day');
select is(pg_temp.q('{"metric":"workout_route"}'),'{"error":"invalid_request"}'::jsonb,'a workout route is location and is not queried');
-- As the role the Worker's router calls with (anon), not the superuser: the read creates nothing, so it needs no TEMP right.
select set_config('t.body', jsonb_build_object('metric','steps_window','from','2026-11-02','to','2026-11-15','grain','week','stats',jsonb_build_array('mean'))::text, true),
  set_config('t.at', extract(epoch from now())::bigint::text, true);
select set_config('t.sig', pg_temp.sig('health.aggregate.agg-owner.'||md5(current_setting('t.body')), current_setting('t.at')::bigint), true);
set local role anon;
select is(waldo.health_aggregate('agg-owner', current_setting('t.body'), current_setting('t.at')::bigint, current_setting('t.sig'))->>'access','granted','the router role reads aggregates');
reset role;
select * from finish();
rollback;
