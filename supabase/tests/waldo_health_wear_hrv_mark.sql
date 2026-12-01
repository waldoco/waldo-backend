begin;
create extension if not exists pgtap with schema extensions;
select plan(22);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- The series read marks every reading from Waldo's own watch app, the night's RMSSD and the all-day readings alike, so the
-- producer can count each only while its switch is on. The mark needs source health_connect, read_api wear_sensor and package
-- com.heywaldo.app; signal and method do not matter. Nothing else of the origin leaves the database. Synthetic owner and
-- values throughout; each reading's value is only its label here.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.iso(t timestamptz) returns text language sql as $$ select to_char(t at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') $$;
create function pg_temp.today() returns date language sql as $$ select (now() at time zone 'UTC')::date $$;
create function pg_temp.origin(api text,package text) returns jsonb language sql as $$
  select jsonb_build_object('read_api',api,'source_bundle_id',null,'source_package_name',package,'source_version',null,'source_revision',null,'device_ref',null,'recording_method','automatic') $$;
create function pg_temp.wear() returns jsonb language sql as $$ select pg_temp.origin('wear_sensor','com.heywaldo.app') $$;
-- A night-long reading of one signal, dated to the morning it ends.
create function pg_temp.night(id text,signal text,unit text,method text,val numeric,origin jsonb) returns jsonb language sql as $$
  select jsonb_strip_nulls(jsonb_build_object('sample_id',id,'revision',1,'signal',signal,'unit',unit,'method',method,'value',val,
    'day',((now()-interval '2 hours') at time zone 'UTC')::date,'start_at',pg_temp.iso(now()-interval '9 hours'),'end_at',pg_temp.iso(now()-interval '2 hours'),'utc_offset_minutes',0,'origin',origin)) $$;
create function pg_temp.hour(id text,val numeric,origin jsonb) returns jsonb language sql as $$
  select jsonb_build_object('sample_id',id,'revision',1,'signal','heart_rate_window','unit','beats_per_minute','value',val,'min',val-5,'max',val+8,'n_samples',40,
    'day',((date_trunc('hour',now())-interval '5 hours') at time zone 'UTC')::date,'start_at',pg_temp.iso(date_trunc('hour',now())-interval '5 hours'),'end_at',pg_temp.iso(date_trunc('hour',now())-interval '4 hours'),'utc_offset_minutes',0,'origin',origin) $$;
create function pg_temp.steps(id text,val numeric,origin jsonb) returns jsonb language sql as $$
  select pg_temp.hour(id,val,origin) - 'min' - 'max' - 'n_samples' || '{"signal":"steps_window","unit":"count"}'::jsonb $$;
create function pg_temp.batch(rid text,before_anchor text,after_anchor text,samples jsonb,src text default 'health_connect') returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source',src,'consent_epoch',1,'timezone','UTC','anchor_before',before_anchor,'anchor_after',after_anchor,'samples',samples,'deletions','[]'::jsonb) $$;
create function pg_temp.read(signals jsonb) returns jsonb language sql as $$
  select pg_temp.h('series_read','wear-owner',jsonb_build_object('from',pg_temp.today()-2,'to',pg_temp.today(),'signals',signals)) $$;
-- Each returned reading's value, against whether it carries each mark.
create function pg_temp.marks(signals jsonb) returns jsonb language sql as $$
  select coalesce(jsonb_object_agg(s->>'value', jsonb_build_object('wear', coalesce(s->'waldo_wear','false'::jsonb), 'samsung', coalesce(s->'samsung_writer','false'::jsonb))), '{}'::jsonb)
  from jsonb_array_elements(pg_temp.read(signals)->'sources'->0->'samples') s $$;

insert into auth.users(id,email) values ('e7000000-0000-0000-0000-0000000000e7','wear@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('e8000000-0000-0000-0000-0000000000e8','e7000000-0000-0000-0000-0000000000e7','wear-owner','wear@example.invalid');
select is(pg_temp.h('consent_grant','wear-owner',jsonb_build_object('request_id','grant-w-storage01','source','health_connect','purpose','storage_compute','version',2,'expected_epoch',0,'age_attested_18_plus',true))->'consent'->>'status','granted','the owner grants storage for Health Connect');

select is(pg_temp.h('ingest','wear-owner',pg_temp.batch('wear-0001',null::text,'wa1',jsonb_build_array(
  pg_temp.night('h-wear','overnight_hrv','milliseconds','rmssd',41,pg_temp.wear()),
  pg_temp.night('h-sdnn','overnight_hrv','milliseconds','sdnn',42,pg_temp.wear()),
  pg_temp.night('h-hcapi','overnight_hrv','milliseconds','rmssd',43,pg_temp.origin('health_connect','com.heywaldo.app')),
  pg_temp.night('h-otherpkg','overnight_hrv','milliseconds','rmssd',44,pg_temp.origin('wear_sensor','com.example.ringapp')),
  pg_temp.night('h-nopkg','overnight_hrv','milliseconds','rmssd',45,pg_temp.origin('wear_sensor',null)),
  pg_temp.night('h-samsung','overnight_hrv','milliseconds','rmssd',46,pg_temp.origin('health_connect','com.sec.android.app.shealth')))))->>'accepted','6','overnight HRV readings of every origin are stored');

select is(pg_temp.marks('["overnight_hrv"]')->'41','{"wear":true,"samsung":false}'::jsonb,'the night''s RMSSD from Waldo''s watch app is marked as the watch''s');
select is(pg_temp.marks('["overnight_hrv"]')->'42','{"wear":true,"samsung":false}'::jsonb,'so is an SDNN reading from the same origin: the method does not decide the mark');
select is(pg_temp.marks('["overnight_hrv"]')->'43','{"wear":false,"samsung":false}'::jsonb,'Waldo''s package under another read API is not');
select is(pg_temp.marks('["overnight_hrv"]')->'44','{"wear":false,"samsung":false}'::jsonb,'the watch read API with another package is not');
select is(pg_temp.marks('["overnight_hrv"]')->'45','{"wear":false,"samsung":false}'::jsonb,'nor with no package recorded');
select is(pg_temp.marks('["overnight_hrv"]')->'46','{"wear":false,"samsung":true}'::jsonb,'Samsung Health''s reading keeps its own mark, never the watch''s');

-- The watch's all-day readings are marked as the night is: an hour of heart rate and of steps, a blood-oxygen reading and a
-- resting rate. The phone's own Health Connect hour beside the watch's, under its own id, is not, nor is any other package's.
select is(pg_temp.h('ingest','wear-owner',pg_temp.batch('wear-0002','wa1','wa2',jsonb_build_array(
  pg_temp.night('s-wear','sleep_duration','minutes','asleep_duration',421,pg_temp.wear()),
  pg_temp.night('r-wear','resting_heart_rate','beats_per_minute','overnight_resting',51,pg_temp.wear()),
  pg_temp.night('o-wear','spo2','percent',null,96,pg_temp.wear()),
  pg_temp.hour('w-wear',61,pg_temp.wear()),
  pg_temp.hour('w-phone',71,pg_temp.origin('health_connect','com.sec.android.app.shealth')),
  pg_temp.hour('w-ring',81,pg_temp.origin('wear_sensor','com.example.ringapp')),
  pg_temp.steps('st-wear',812,pg_temp.wear()),
  pg_temp.steps('st-phone',790,pg_temp.origin('health_connect','com.google.android.apps.fitness')))))->>'accepted','8','sleep, resting, blood-oxygen, hourly heart-rate and step readings are stored, watch and phone side by side');
select is(pg_temp.marks('["sleep_duration","resting_heart_rate","spo2"]'),
  '{"421":{"wear":true,"samsung":false},"51":{"wear":true,"samsung":false},"96":{"wear":true,"samsung":false}}'::jsonb,'the watch''s sleep, resting rate and blood oxygen are each marked as the watch''s');
select is(pg_temp.marks('["heart_rate_window"]'),
  '{"61":{"wear":true,"samsung":false},"71":{"wear":false,"samsung":true},"81":{"wear":false,"samsung":false}}'::jsonb,'the watch''s heart-rate hour is the watch''s; the phone''s hour beside it and another package''s are not');
select is(pg_temp.marks('["steps_window"]'),
  '{"812":{"wear":true,"samsung":false},"790":{"wear":false,"samsung":false}}'::jsonb,'the watch''s step hour is the watch''s; the phone''s is not');
-- An hour of heart rate is returned with its lowest and its highest, whoever wrote it; no other signal carries either.
select is((select jsonb_build_object('min',s->'min','max',s->'max') from jsonb_array_elements(pg_temp.read('["heart_rate_window"]')->'sources'->0->'samples') s where s->>'value'='61'),
  '{"min":56,"max":69}'::jsonb,'the watch''s heart-rate hour returns its lowest under min and its highest under max');
select is((select jsonb_build_object('min',s->'min','max',s->'max') from jsonb_array_elements(pg_temp.read('["heart_rate_window"]')->'sources'->0->'samples') s where s->>'value'='71'),
  '{"min":66,"max":79}'::jsonb,'and so does the phone''s');
select ok(not exists (select 1 from jsonb_array_elements(pg_temp.read('["steps_window","spo2","resting_heart_rate"]')->'sources'->0->'samples') s where s ? 'min' or s ? 'max'),
  'a step hour, a blood-oxygen reading and a resting rate carry no min or max');

-- The same reading in another source's batch is not the watch's: the watch app's night rides the Health Connect batch only.
select is(pg_temp.h('consent_grant','wear-owner',jsonb_build_object('request_id','grant-w-apple001','source','apple','purpose','storage_compute','version',2,'expected_epoch',0,'age_attested_18_plus',true))->'consent'->>'status','granted','the owner grants storage for Apple Health too');
select is(pg_temp.h('ingest','wear-owner',pg_temp.batch('wear-0003',null::text,'wb1',jsonb_build_array(pg_temp.night('h-apple','overnight_hrv','milliseconds','rmssd',47,pg_temp.wear())),'apple'))->>'accepted','1','a watch-origin RMSSD reading in an Apple Health batch is stored');
select is((select coalesce(s->'waldo_wear','false'::jsonb) from jsonb_array_elements(pg_temp.read('["overnight_hrv"]')->'sources') src, jsonb_array_elements(src->'samples') s
  where src->>'source'='apple' and s->>'value'='47'),'false'::jsonb,'but it is not marked as the watch''s');

select ok(position('com.heywaldo.app' in pg_temp.read('["overnight_hrv","sleep_duration","resting_heart_rate","heart_rate_window","steps_window","spo2"]')::text)=0
  and position('wear_sensor' in pg_temp.read('["overnight_hrv","sleep_duration","resting_heart_rate","heart_rate_window","steps_window","spo2"]')::text)=0,'no package name or read API appears anywhere in the read');

-- The daily read and the aggregate (query_health) fold a source's readings per day with no mark, so they leave out every reading
-- whose origin names the watch's read API, whatever its package: only the Health Connect API's RMSSD (43) and Samsung Health's (46)
-- are left of the night. Without that, the watch's 41, 44 and 45 would fold in, and its newest would win the day.
select is(pg_temp.h('consent_grant','wear-owner',jsonb_build_object('request_id','grant-w-model001','source','health_connect','purpose','model_processing','version',2,'expected_epoch',0,'age_attested_18_plus',true))->'consent'->>'status','granted','the owner lets Waldo use Health Connect readings');
select is((select jsonb_agg(jsonb_build_array(d->>'method', d->'n', d->'mean') order by d->>'method') from jsonb_array_elements(pg_temp.h('daily_read','wear-owner',
    jsonb_build_object('from',pg_temp.today()-2,'to',pg_temp.today(),'signals',jsonb_build_array('overnight_hrv')))->'days') d where d->>'source'='health_connect'),
  '[["rmssd",2,44.5]]'::jsonb,'the daily read leaves the watch''s readings out');
select is((select jsonb_agg(b->'mean') from jsonb_array_elements(pg_temp.h('aggregate','wear-owner',jsonb_build_object('metric','overnight_hrv','method','rmssd',
    'from',pg_temp.today()-2,'to',pg_temp.today(),'grain','day','stats',jsonb_build_array('mean')))->'buckets') b),
  '[46]'::jsonb,'and so does the aggregate: Samsung Health''s reading is the night''s newest, not the watch''s');

select * from finish();
rollback;
