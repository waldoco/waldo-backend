begin;
create extension if not exists pgtap with schema extensions;
select plan(29);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- Long health history with consent: older readings are kept only while the owner's long_history grant is live, with no
-- limit; without it, or after withdrawal, 90 days holds. Synthetic owners and readings throughout.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.grant_body(rid text,purpose text) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source','apple','purpose',purpose,'version',2,'expected_epoch',0,'age_attested_18_plus',true) $$;
create function pg_temp.iso(t timestamptz) returns text language sql as $$ select to_char(t at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') $$;
create function pg_temp.rhr(id text,days_back int) returns jsonb language sql as $$
  select jsonb_build_object('sample_id',id,'revision',1,'signal','resting_heart_rate','unit','beats_per_minute','value',55,
    'day',((now()-make_interval(days=>days_back)) at time zone 'UTC')::date,'start_at',pg_temp.iso(now()-make_interval(days=>days_back)-interval '1 hour'),'end_at',pg_temp.iso(now()-make_interval(days=>days_back)),'utc_offset_minutes',0) $$;
create function pg_temp.batch(rid text,before_anchor text,after_anchor text,samples jsonb) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source','apple','consent_epoch',1,'timezone','UTC','anchor_before',before_anchor,'anchor_after',after_anchor,'samples',samples,'deletions','[]'::jsonb) $$;
create function pg_temp.hist(rid text,cur text,samples jsonb) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source','apple','consent_epoch',1,'timezone','UTC','history',jsonb_build_object('kind','resting_heart_rate','cursor',cur),'samples',samples,'deletions','[]'::jsonb) $$;
create sequence pg_temp.lh_n;
-- A long-history change at the server's current epoch, each with its own request id.
create function pg_temp.lh(action text) returns jsonb language sql as $$
  select pg_temp.h('long_history_change','long-owner',jsonb_build_object('request_id','long-req-'||nextval('pg_temp.lh_n'),'action',action,'version',1,
    'expected_epoch',coalesce((select epoch from waldo.health_long_history where owner_id='a8000000-0000-0000-0000-0000000000a8'),0))) $$;
create function pg_temp.kept(owner uuid) returns int language sql as $$ select count(*)::int from waldo.health_samples where owner_id=owner and payload is not null $$;

insert into auth.users(id,email) values ('a7000000-0000-0000-0000-0000000000a7','long@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('a8000000-0000-0000-0000-0000000000a8','a7000000-0000-0000-0000-0000000000a7','long-owner','long@example.invalid');

select ok(has_function_privilege('anon','waldo.health_long_history_change(text,text,bigint,text)','execute'),'the Worker reaches the consent change as its siblings are reached');
select ok(not has_function_privilege('authenticated','waldo.health_long_history_change(text,text,bigint,text)','execute'),'a signed-in client cannot call it directly');
select throws_ok($$ select waldo.health_long_history_change('long-owner','{"request_id":"long-req-x1","action":"grant","version":1,"expected_epoch":0}',extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned call is refused');
select is(pg_temp.lh('grant')->>'error','consent_required','long history needs live storage consent first');
select is(pg_temp.h('consent_grant','long-owner',pg_temp.grant_body('grant-l-storage1','storage_compute'))->'consent'->>'status','granted','the owner grants storage');

-- Not granted: 90 days holds at ingest.
select is(pg_temp.h('ingest','long-owner',pg_temp.batch('long-0001',null,'l1',jsonb_build_array(pg_temp.rhr('r-30',30),pg_temp.rhr('r-200',200))))->>'accepted','1','without the grant a reading older than 90 days is not stored');
select is(pg_temp.kept('a8000000-0000-0000-0000-0000000000a8'),1,'only the recent reading is kept');

-- Granted: older readings are stored, however old (a reading from ten years back included).
select is(pg_temp.lh('grant')->>'long_history','granted','the owner grants long history');
select is(pg_temp.h('ingest','long-owner',pg_temp.batch('long-0002',null,'l2',jsonb_build_array(pg_temp.rhr('r-200b',200),pg_temp.rhr('r-700',700),pg_temp.rhr('r-3650',3650))))->>'accepted','3','with the grant readings of any age are stored');
select is((waldo.health_retention_apply('a8000000-0000-0000-0000-0000000000a8','a7000000-0000-0000-0000-0000000000a7')->>'raw_deleted')::int,0,'the sweep keeps them while the grant is live');
select is(pg_temp.kept('a8000000-0000-0000-0000-0000000000a8'),4,'all four readings are kept');

-- The onboarding history upload: chunks in history mode, resumable from their cursor, never moving the live anchor.
select is(pg_temp.h('ingest','long-owner',pg_temp.hist('hist-0001','2019-01',jsonb_build_array(pg_temp.rhr('h-2000',2000),pg_temp.rhr('h-2001',2001))))->>'accepted','2','a history chunk stores years-old readings');
select is(pg_temp.h('ingest','long-owner',pg_temp.hist('hist-0001','2019-01',jsonb_build_array(pg_temp.rhr('h-2000',2000),pg_temp.rhr('h-2001',2001))))->>'replayed','true','the same chunk again is a replay');
select is(pg_temp.h('ingest','long-owner',pg_temp.hist('hist-0002','2018-06',jsonb_build_array(pg_temp.rhr('h-2200',2200))))->>'cursor','2018-06','the next chunk answers with its cursor');
select is(pg_temp.h('history_progress','long-owner')-'kinds','{"horizon":null,"long_history":true}'::jsonb,'progress says long history is granted and nothing is too old to keep');
select is(pg_temp.h('history_progress','long-owner')->'kinds',jsonb_build_array(jsonb_build_object('source','apple','kind','resting_heart_rate','cursor','2018-06','chunks',2,'samples',3)),'progress per kind: the last cursor, chunks and samples, the replay not counted');
select is((select anchor from waldo.health_anchors where owner_id='a8000000-0000-0000-0000-0000000000a8' and source='apple'),'l2','the live sync anchor is untouched');
select is(pg_temp.h('ingest','long-owner',pg_temp.hist('hist-0003','x',jsonb_build_array()) || '{"anchor_after":"z"}')->>'error','invalid_request','a history chunk carries no anchor');
select is(pg_temp.h('ingest','long-owner',jsonb_set(pg_temp.hist('hist-0004','x',jsonb_build_array()),'{history,kind}','"blood_glucose"'))->>'error','invalid_request','a history chunk names a known kind');
select throws_ok($$ select waldo.health_history_progress('long-owner','{}',extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned progress read is refused');

-- Withdrawn: back to 90 days at the next sweep.
select is(pg_temp.lh('withdraw')->>'long_history','withdrawn','the owner withdraws long history');
select is(pg_temp.h('history_progress','long-owner'),jsonb_build_object('horizon',to_char((now() - interval '90 days') at time zone 'UTC','YYYY-MM-DD'),'long_history',false,'kinds','[]'::jsonb),'withdrawing long history drops the resume cursors, so a new grant sends the history again');
select is((waldo.health_retention_apply('a8000000-0000-0000-0000-0000000000a8','a7000000-0000-0000-0000-0000000000a7')->>'raw_deleted')::int,6,'the next sweep deletes readings older than 90 days');
select is(pg_temp.kept('a8000000-0000-0000-0000-0000000000a8'),1,'the recent reading stays');

-- Storage withdrawal deletes the source's readings, so its resume cursor goes too.
select is(pg_temp.h('ingest','long-owner',pg_temp.hist('hist-0009','2026-10',jsonb_build_array(pg_temp.rhr('h-10',10))))->>'accepted','1','a recent history chunk after the long-history withdrawal');
select pg_temp.h('consent_withdraw','long-owner',jsonb_build_object('request_id','long-withdraw-01','source','apple','purpose','storage_compute','expected_epoch',1));
select is(pg_temp.h('history_progress','long-owner')->'kinds','[]'::jsonb,'withdrawing storage consent drops that source''s resume cursor');
select is(pg_temp.h('long_history_change','long-owner',jsonb_build_object('request_id','long-req-stale','action','grant','version',1,'expected_epoch',0))->>'error','epoch_conflict','a stale epoch is refused');
select is(pg_temp.h('long_history_change','long-owner',jsonb_build_object('request_id','long-req-2','action','grant','version',1,'expected_epoch',0))->>'replayed','true','a request id seen before answers its first response');
select is(pg_temp.h('long_history_change','long-owner',jsonb_build_object('request_id','long-req-2','action','withdraw','version',1,'expected_epoch',0))->>'error','idempotency_conflict','the same request id with another body is refused');
select * from finish();
rollback;
