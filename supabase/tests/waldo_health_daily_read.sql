begin;
create extension if not exists pgtap with schema extensions;
select plan(18);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- The long-history read for baselines: per source, signal, method and day, the count, mean, sum and newest value, under a
-- live storage consent. Synthetic owners and readings throughout.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.grant_body(rid text,purpose text) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source','apple','purpose',purpose,'version',2,'expected_epoch',0,'age_attested_18_plus',true) $$;
create function pg_temp.sample(owner_id uuid,signal text,id text,days_back int,end_h int,payload jsonb) returns void language sql as $$
  insert into waldo.health_samples(owner_id,source,signal,sample_id,revision,epoch,day,start_at,end_at,utc_offset_minutes,payload)
  values (owner_id,'apple',signal,id,1,1,(now() - make_interval(days => days_back))::date,
    date_trunc('day', now() - make_interval(days => days_back)) + make_interval(hours => end_h - 1), date_trunc('day', now() - make_interval(days => days_back)) + make_interval(hours => end_h), 0, payload) $$;

insert into auth.users(id,email) values ('f1000000-0000-0000-0000-0000000000f1','daily@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('f4000000-0000-0000-0000-0000000000f4','f1000000-0000-0000-0000-0000000000f1','daily-owner','daily@example.invalid');
create temp table body as select jsonb_build_object('from', ((now() - interval '10 days')::date)::text, 'to', (now()::date)::text, 'signals', jsonb_build_array('overnight_hrv','sleep_duration')) as b;

select has_function('waldo','health_daily_read',array['text','text','bigint','text'],'the daily read exists with the router-signed signature');
select ok(not has_function_privilege('authenticated','waldo.health_daily_read(text,text,bigint,text)','execute'),'a signed-in client cannot call it directly');
select ok(has_function_privilege('anon','waldo.health_daily_read(text,text,bigint,text)','execute'),'the Worker reaches it as its siblings are reached');
select throws_ok($$ select waldo.health_daily_read('daily-owner',(select b::text from body),extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned call is refused');
select is(pg_temp.h('daily_read','nobody',(select b from body)),'{"error":"not_linked"}'::jsonb,'an unknown owner object is not linked');
select is((select count(*)::int from unnest(array[
    jsonb_build_object('from',((now() - interval '500 days')::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('spo2')),
    jsonb_build_object('from',(now()::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('workout')),
    jsonb_build_object('from',(now()::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('spo2','spo2','spo2','spo2','spo2','spo2','spo2','spo2','spo2')),
    jsonb_build_object('from',(now()::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('spo2'),'owner','x')]) bad
  where pg_temp.h('daily_read','daily-owner',bad)->>'error' = 'invalid_request'),4,'a range past 400 days, an unknown signal, more than eight signals or an extra key is refused');

select pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','overnight_hrv','hrv-r',1,6,'{"value":50,"method":"rmssd"}');
select pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','overnight_hrv','hrv-s',1,7,'{"value":90,"method":"sdnn"}');
select pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','sleep_duration','night',2,7,'{"value":420}');
select pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','sleep_duration','nap',2,15,'{"value":30}');
select pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','sleep_duration','odd',3,7,'{"value":"lots"}');

select is(pg_temp.h('daily_read','daily-owner',(select b from body))->>'access','consent_required','without storage consent nothing is read');
select is(jsonb_array_length(pg_temp.h('daily_read','daily-owner',(select b from body))->'days'),0,'and no day comes back');
select is(pg_temp.h('consent_grant','daily-owner',pg_temp.grant_body('grant-d-storage1','storage_compute'))->'consent'->>'status','granted','the owner grants storage');
select is(jsonb_array_length(pg_temp.h('daily_read','daily-owner',(select b from body))->'days'),0,'storage alone reads nothing: every caller is a model, so model use is needed too');
select is(pg_temp.h('consent_grant','daily-owner',pg_temp.grant_body('grant-d-model01','model_processing'))->'consent'->>'status','granted','the owner allows model use');
select is((select array_agg(d->>'method' order by d->>'method') from jsonb_array_elements(pg_temp.h('daily_read','daily-owner',(select b from body))->'days') d where d->>'signal'='overnight_hrv'),
  array['rmssd','sdnn'],'two HRV methods on one day come back as two rows, never blended');
select is((select jsonb_build_object('n',d->'n','mean',d->'mean','sum',d->'sum','newest',d->'newest') from jsonb_array_elements(pg_temp.h('daily_read','daily-owner',(select b from body))->'days') d where d->>'signal'='sleep_duration'),
  '{"n":2,"mean":225,"sum":450,"newest":30}'::jsonb,'a night and a nap: count, mean, sum and the newest by end time; a non-numeric value is skipped');
select is((select count(*)::int from jsonb_array_elements(pg_temp.h('daily_read','daily-owner',(select b from body))->'days') d where d ? 'start_at' or d ? 'sample_id' or d ? 'payload'),0,'no sample, time or payload leaves');

select is(pg_temp.h('daily_read','daily-owner',jsonb_build_object('from',((now() - interval '3 years')::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('resting_heart_rate'))),
  '{"error":"invalid_request","reason":"window_over_400_days","max_days":400}'::jsonb,'a three-year range is refused whole with the paging guidance, never cut short');

-- Health revision 22 kinds: the day's row carries the hourly windows' sum and the single reading's newest; a route is refused.
select pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','water_window','wa1',1,8,'{"value":300}'), pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','water_window','wa2',1,9,'{"value":450}'),
  pg_temp.sample('f4000000-0000-0000-0000-0000000000f4','blood_pressure','bp1',1,9,'{"value":128,"detail":{"systolic_mmhg":128,"diastolic_mmhg":82}}');
select is((select jsonb_build_object('n',d->'n','sum',d->'sum') from jsonb_array_elements(pg_temp.h('daily_read','daily-owner',jsonb_build_object('from',((now() - interval '10 days')::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('water_window')))->'days') d),
  '{"n":2,"sum":750}'::jsonb,'two hourly windows of water add up');
select is((select d->'newest' from jsonb_array_elements(pg_temp.h('daily_read','daily-owner',jsonb_build_object('from',((now() - interval '10 days')::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('blood_pressure')))->'days') d),
  '128'::jsonb,'a blood pressure reading is carried by its systolic value');
select is(pg_temp.h('daily_read','daily-owner',jsonb_build_object('from',(now()::date)::text,'to',(now()::date)::text,'signals',jsonb_build_array('workout_route'))),
  '{"error":"invalid_request"}'::jsonb,'a workout route is not read by the day');
select * from finish();
rollback;
