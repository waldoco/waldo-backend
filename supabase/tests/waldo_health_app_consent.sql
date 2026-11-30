begin;
create extension if not exists pgtap with schema extensions;
select plan(19);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- The app source: the owner's own word in the app, with no device behind it. Its two grants on copy 5 through the one consent
-- path, no upload in its name, a feel tap and a Form row on its basis, never accepted, and a withdrawal like any source's.
-- Synthetic owners and values.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.grant_body(rid text,purpose text,version int default 5,src text default 'app') returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source',src,'purpose',purpose,'version',version,'expected_epoch',0,'age_attested_18_plus',true) $$;
create function pg_temp.model_read(owner text) returns jsonb language plpgsql as $$
declare a bigint:=extract(epoch from now())::bigint;
begin return waldo.health_context_read(owner,a,pg_temp.sig('healthctx.read.'||owner,a)); end $$;
create function pg_temp.tap(owner text) returns bigint language plpgsql as $$
declare t text:=jsonb_build_object('value',2,'day',to_char((now() at time zone 'UTC')::date,'YYYY-MM-DD'),'at',to_char(now() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'))::text; a bigint:=extract(epoch from now())::bigint;
begin return waldo.health_feel_add(owner,t,a,pg_temp.sig('health.feel_add.'||owner||'.'||md5(t),a)); end $$;
-- A Form from the tap alone, as the producer writes it: Recovery and Weight unavailable, Form a candidate on the app basis.
create function pg_temp.ctx(activation text default 'candidate_unaccepted',src text default 'app') returns jsonb language sql as $$
  select jsonb_build_object('day',to_char((now() at time zone 'UTC')::date,'YYYY-MM-DD'),'timezone','UTC','read_at',to_char(now() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'basis',jsonb_build_array(jsonb_build_object('source',src,'consent_epoch',1)),'recovery',jsonb_build_object('reason','missing_sleep'),
    'form',jsonb_build_object('score',25,'zone','low','confidence',0.3,'algorithm_version','form.v11','activation',activation,'hrv_method',null),
    'weight',jsonb_build_object('reason','calendar_demand_unavailable'),'sleep_debt',jsonb_build_object('state','unavailable','reason','missing_sleep'),
    'drivers','[]'::jsonb,'freshness','fresh','tags','[]'::jsonb) $$;

insert into auth.users(id,email) values ('a1000000-0000-0000-0000-00000000a99a','app-consent@example.invalid'),('b1000000-0000-0000-0000-00000000b99b','app-none@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('a3000000-0000-0000-0000-00000000a99a','a1000000-0000-0000-0000-00000000a99a','app-owner','app-consent@example.invalid'),
  ('b3000000-0000-0000-0000-00000000b99b','b1000000-0000-0000-0000-00000000b99b','app-none','app-none@example.invalid');

select is(pg_temp.h('consent_grant','app-owner',pg_temp.grant_body('app-grant-v2xx','storage_compute',2)),'{"error":"invalid_request"}'::jsonb,'the app source refuses the device copy');
select is(pg_temp.h('consent_grant','app-owner',pg_temp.grant_body('app-grant-w4xx','storage_compute',5,'whoop')),'{"error":"invalid_request"}'::jsonb,'and WHOOP refuses the app copy');
select is(pg_temp.tap('app-owner'),0::bigint,'with no consent a tap is refused');
select is(pg_temp.h('consent_list','app-owner'),'{"consents":[]}'::jsonb,'and nothing is listed before a grant');
select is((pg_temp.h('consent_grant','app-owner',pg_temp.grant_body('app-grant-store','storage_compute'))->'consent') - 'granted_at',
  '{"consent_class":"health_processing","source":"app","purpose":"storage_compute","version":5,"status":"granted","epoch":1,"withdrawn_at":null,"deletion_state":"not_required"}'::jsonb,'storage is granted on copy 5');
select is(pg_temp.h('consent_grant','app-owner',pg_temp.grant_body('app-grant-model','model_processing'))->'consent'->>'status','granted','and model use');
select is((select count(*)::int from jsonb_array_elements(pg_temp.h('consent_list','app-owner')->'consents') c where c->>'source'='app' and (c->>'version')::int=5),2,'the list shows both, on copy 5');
select ok(pg_temp.tap('app-owner') > 0,'a tap is kept under the app source''s storage consent alone');
select is(pg_temp.h('ingest','app-owner',jsonb_build_object('request_id','app-upload-001','source','app','consent_epoch',1,'timezone','UTC','anchor_before',null,'anchor_after','a1','samples','[]'::jsonb,'deletions','[]'::jsonb)),
  '{"error":"invalid_request"}'::jsonb,'nothing is uploaded in its name');
select ok((select pg_get_constraintdef(oid) from pg_constraint where conname='health_samples_source_check') !~ '''app''','and the samples table still has no app source');

select is(pg_temp.h('context_write','app-owner',pg_temp.ctx())->>'written','true','a Form from the tap alone is written on the app basis');
select is(pg_temp.model_read('app-owner')->'context'->'form'->>'algorithm_version','form.v11','and the model''s read returns it while both grants are live');
select is(pg_temp.h('context_write','app-owner',pg_temp.ctx('accepted'))->>'error','invalid_request','a row on the app basis is never accepted');
select is(pg_temp.h('context_write','app-none',pg_temp.ctx())->>'error','consent_required','an owner without the app grant gets no row on its basis');
select is(pg_temp.h('context_write','app-owner',pg_temp.ctx('candidate_unaccepted','oura'))->>'error','invalid_request','the basis list is still closed');

select is(pg_temp.h('consent_withdraw','app-owner',jsonb_build_object('request_id','app-withdraw-1','source','app','purpose','storage_compute','expected_epoch',1))->'consent'->>'status','withdrawn','the owner withdraws it like any source');
select is((select count(*)::int from public.health_context_daily where user_id='a1000000-0000-0000-0000-00000000a99a'),0,'and the derived rows go with it');
select is(pg_temp.model_read('app-owner'),null,'so the model reads no Form');
select is(pg_temp.h('context_write','app-owner',pg_temp.ctx())->>'error','consent_required','and no new row is taken on its basis');

select * from finish();
rollback;
