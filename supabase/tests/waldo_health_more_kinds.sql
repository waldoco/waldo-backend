begin;
create extension if not exists pgtap with schema extensions;
select plan(15);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- Health contract revision 22: the kinds beyond revision 21. Every value here is synthetic.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.iso(t timestamptz) returns text language sql as $$ select to_char(t at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') $$;
create function pg_temp.pt(id text,sig text,unit text,v numeric,extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('sample_id',id,'revision',0,'signal',sig,'unit',unit,'value',v,'day',((now()-interval '180 minutes') at time zone 'UTC')::date,
    'start_at',pg_temp.iso(now()-interval '180 minutes'),'end_at',pg_temp.iso(now()-interval '180 minutes'),'utc_offset_minutes',0) || extra $$;
create function pg_temp.hr(id text,sig text,unit text,v numeric,extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('sample_id',id,'revision',0,'signal',sig,'unit',unit,'value',v,'day',(date_trunc('hour',now()-interval '3 hours') at time zone 'UTC')::date,
    'start_at',pg_temp.iso(date_trunc('hour',now()-interval '3 hours')),'end_at',pg_temp.iso(date_trunc('hour',now()-interval '3 hours')+interval '1 hour'),'utc_offset_minutes',0) || extra $$;
create function pg_temp.batch(rid text,samples jsonb,deletions jsonb default '[]',per_sample boolean default false) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source','apple','consent_epoch',1,'timezone','UTC','anchor_before',null,'anchor_after','a-'||rid,'samples',samples,'deletions',deletions)
    || case when per_sample then '{"rejection":"per_sample"}'::jsonb else '{}'::jsonb end $$;
create function pg_temp.rejected(idx int,sig text) returns jsonb language sql as $$ select jsonb_build_object('change','sample','index',idx,'signal',sig,'reason','invalid_sample') $$;
create function pg_temp.stored(sid text) returns jsonb language sql as $$
  select s.payload from waldo.health_samples s join waldo.owners o on o.id=s.owner_id where o.do_name='kinds-owner' and s.sample_id=sid $$;
create function pg_temp.series(sigs text[]) returns jsonb language sql as $$
  select pg_temp.h('series_read','kinds-owner',jsonb_build_object('from',((now() at time zone 'UTC')::date-3)::text,'to',((now() at time zone 'UTC')::date+1)::text,'signals',to_jsonb(sigs))) $$;
insert into auth.users(id,email) values ('7f100000-0000-0000-0000-0000000000a1','kinds@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('7f300000-0000-0000-0000-0000000000a3','7f100000-0000-0000-0000-0000000000a1','kinds-owner','kinds@example.invalid');
select pg_temp.h('consent_grant','kinds-owner',jsonb_build_object('request_id','grant-kinds-st1','source','apple','purpose','storage_compute','version',2,'expected_epoch',0,'age_attested_18_plus',true));


select is(pg_temp.h('ingest','kinds-owner',pg_temp.batch('kinds-all-000001',jsonb_build_array(
  pg_temp.hr('hr:water','water_window','millilitres',250),
  pg_temp.hr('hr:flights','flights_climbed_window','count',4),
  pg_temp.hr('hr:walk','walking_speed_window','metres_per_second',1.3,'{"min":0.9,"max":1.6,"n_samples":7}'),
  pg_temp.pt('pt:height','height','metres',1.78),
  pg_temp.pt('pt:bp','blood_pressure','millimetres_of_mercury',118,'{"diastolic":76}'),
  pg_temp.pt('pt:alert','health_alert','count',1,'{"kind":"irregular_rhythm"}'),
  pg_temp.pt('pt:ecg','ecg','count',1,'{"classification":"sinus_rhythm","avg_hr_bpm":64}'),
  pg_temp.pt('pt:mind','state_of_mind','valence',0.4,'{"kind":"daily_mood","labels":["calm","content"],"associations":["work"]}'),
  pg_temp.pt('pt:route','workout_route','count',3,'{"workout_id":"HK:w9","points":[[0,12.9716,77.5946],[60,12.9721,77.5951],[120,12.9729,77.5960]]}')))) ->>'accepted','9',
  'one of each new shape is stored: a total, a whole count, a mean with its range, a point, blood pressure, an alert, an ECG result, a mood log and a route');
select is(pg_temp.stored('pt:bp')->>'diastolic','76','a reading keeps its kind-specific keys as sent');
select is(jsonb_array_length(pg_temp.stored('pt:route')->'points'),3,'and a route keeps its points');
select is(pg_temp.h('ingest','kinds-owner',pg_temp.batch('kinds-again-0001',jsonb_build_array(pg_temp.pt('pt:height','height','metres',1.78))))->>'ignored','1','the same reading again is ignored, keyed by its store id');

create temp table mixed as select pg_temp.h('ingest','kinds-owner',pg_temp.batch('kinds-mixed-0001',jsonb_build_array(
  pg_temp.hr('bad:water','water_window','litres',250),
  pg_temp.hr('bad:flights','flights_climbed_window','count',4.5),
  pg_temp.pt('bad:window','water_window','millilitres',250),
  pg_temp.hr('bad:mean','walking_speed_window','metres_per_second',2,'{"min":0.9,"max":1.6,"n_samples":7}'),
  pg_temp.pt('bad:height','height','metres',178),
  pg_temp.pt('bad:bp','blood_pressure','millimetres_of_mercury',118,'{"diastolic":130}'),
  pg_temp.pt('bad:alert','health_alert','count',1,'{"kind":"panic"}'),
  pg_temp.pt('bad:ecg','ecg','count',1,'{"classification":"sinus_rhythm","voltages":[0.1]}'),
  pg_temp.pt('bad:mind','state_of_mind','valence',0.4,'{"kind":"daily_mood","labels":["Great about the board call"],"associations":[]}'),
  pg_temp.pt('bad:route','workout_route','count',2,'{"workout_id":"HK:w9","points":[[0,12.9,77.5],[60,12.9,77.5],[120,12.9,77.5]]}'),
  pg_temp.pt('bad:order','workout_route','count',2,'{"workout_id":"HK:w9","points":[[60,12.9,77.5],[0,12.9,77.5]]}'),
  pg_temp.pt('bad:text','height','metres',1.78,'{"note":"after lunch"}'),
  pg_temp.pt('ok:height','height','metres',1.8)),'[]',true)) as r;
select is((select r->>'accepted' from mixed),'1','a per-sample batch stores its one good reading');
select is((select r->'rejected' from mixed),jsonb_build_array(
  pg_temp.rejected(0,'water_window'),pg_temp.rejected(1,'flights_climbed_window'),pg_temp.rejected(2,'water_window'),pg_temp.rejected(3,'walking_speed_window'),
  pg_temp.rejected(4,'height'),pg_temp.rejected(5,'blood_pressure'),pg_temp.rejected(6,'health_alert'),pg_temp.rejected(7,'ecg'),pg_temp.rejected(8,'state_of_mind'),
  pg_temp.rejected(9,'workout_route'),pg_temp.rejected(10,'workout_route'),pg_temp.rejected(11,'height')),
  'and refuses a wrong unit, a fraction of a count, a point reading as a window, a mean outside its range, a unit mistake, a diastolic above the systolic, an unknown alert, ECG voltages, free text as a mood word, a route that does not count or run forward, and a stray note');
select ok(pg_temp.stored('bad:text') is null and pg_temp.stored('bad:ecg') is null,'no refused reading is stored');
select ok((select r from mixed)::text !~ 'board call|after lunch|voltages','the receipt carries no value or text of a refused reading');

select is(pg_temp.h('ingest','kinds-owner',pg_temp.batch('kinds-cycle-00001',jsonb_build_array(pg_temp.pt('pt:cycle','cycle_record','count',1,'{"kind":"menstrual_flow","level":"light"}')),'[]',true))->'rejected'->0->>'signal',null,
  'cycle tracking is not a kind: it needs its own consent');
select is((select jsonb_array_length(pg_temp.series(array['water_window','height','workout_route'])->'sources'->0->'samples')),4,'the series read returns the stored new kinds (a total, two heights, a route)');
select is((select s->'detail'->>'diastolic' from jsonb_array_elements(pg_temp.series(array['blood_pressure'])->'sources'->0->'samples') s),'76','and a reading''s kind-specific keys come back under detail');
select ok((select bool_and(not (s ? 'detail')) from jsonb_array_elements(pg_temp.series(array['water_window'])->'sources'->0->'samples') s) ,'while a plain total carries none');
select is(pg_temp.h('series_read','kinds-owner',jsonb_build_object('from',((now() at time zone 'UTC')::date-3)::text,'to',((now() at time zone 'UTC')::date+1)::text,'signals','["cycle_record"]'::jsonb))->>'error','invalid_request','the series read refuses a kind it does not know');
select is(pg_temp.h('ingest','kinds-owner',pg_temp.batch('kinds-del-000001',jsonb_build_array(),jsonb_build_array(jsonb_build_object('sample_id','pt:height','signal','height','revision',5))))->>'deleted','1','a deletion of a new kind is taken, as for any kind');
select is((select count(*)::int from waldo.health_samples where signal in ('water_window','blood_pressure','workout_route','ecg','state_of_mind','health_alert') and payload is not null),6,'and the others stay');

select * from finish();
rollback;
