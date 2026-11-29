begin;
create extension if not exists pgtap with schema extensions;
select plan(19);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');
-- Phone contacts and location: consent per source and purpose, idempotent uploads, 30-day location, deletion on
-- withdrawal. Synthetic owners, contacts and points throughout.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.p(op text,owner text,body jsonb) returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin execute format('select waldo.%I($1,$2,$3,$4)','phone_context_'||op) into r using owner,t,a,pg_temp.sig('phone_context.'||op||'.'||owner||'.'||md5(t),a); return r; end $$;
create function pg_temp.c(source text,purpose text,action text,epoch int) returns jsonb language sql as $$
  select pg_temp.p('consent','pc-owner',jsonb_build_object('source',source,'purpose',purpose,'action',action,'version',1,'expected_epoch',epoch,'request_id','req-consent-1')) $$;
insert into auth.users(id,email) values ('ac000000-0000-0000-0000-0000000000ac','pc@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('ad000000-0000-0000-0000-0000000000ad','ac000000-0000-0000-0000-0000000000ac','pc-owner','pc@example.invalid');
create temp table up as select jsonb_build_object('request_id','req-up-00001','source','contacts','device_id','device-0001','consent_epoch',1,'mode','full',
  'upserts',jsonb_build_array(jsonb_build_object('contact_ref','c1','display_name','Ana Test','phones',jsonb_build_array('+1 555 0100'),'emails',jsonb_build_array('ana@example.com'))),'removed','[]'::jsonb) as b;

select throws_ok($$ select waldo.phone_context_read('pc-owner','{"source":"contacts"}',extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned call is refused');
select ok(not has_function_privilege('authenticated','waldo.phone_context_upload(text,text,bigint,text)','execute'),'a signed-in client cannot upload directly');
select is(pg_temp.p('upload','pc-owner',(select b from up))->>'reason','consent_required','an upload without consent is refused');
select is(pg_temp.c('contacts','model_processing','grant',0)->>'error','storage_consent_required','model use needs storage consent first');
select is(pg_temp.c('contacts','storage_compute','grant',0)->>'epoch','1','the owner grants storage');
select is(pg_temp.p('upload','pc-owner',(select b from up))->>'stored','1','a contact is stored');
select is(pg_temp.p('upload','pc-owner',(select b from up))->>'duplicate','true','the same request is a duplicate');
select is(pg_temp.p('read','pc-owner','{"source":"contacts"}')->>'error','consent_required','reads need model consent too');
select is(pg_temp.c('contacts','model_processing','grant',0)->>'status','granted','the owner grants model use');
select is(pg_temp.p('read','pc-owner','{"source":"contacts","query":"ana"}')->'contacts'->0->>'display_name','Ana Test','the contact reads back');
select is(pg_temp.c('location','storage_compute','grant',0)->>'status','granted','location storage granted');
select is(pg_temp.p('upload','pc-owner',jsonb_build_object('request_id','req-loc-00001','source','location','device_id','device-0001','consent_epoch',1,'points',jsonb_build_array(
  jsonb_build_object('at',now()-interval '1 hour','latitude',18.5,'longitude',73.8,'accuracy_m',50,'change','point'),
  jsonb_build_object('at',now()-interval '40 days','latitude',18.5,'longitude',73.8,'accuracy_m',50,'change','point'))))->>'stored','1','a point older than 30 days is not stored');
select is(pg_temp.c('contacts','storage_compute','withdraw',1)->>'status','withdrawn','withdrawing storage');
select is((select count(*)::int from waldo.phone_contacts),0,'withdrawing storage deletes every stored contact');
select is(pg_temp.c('health','model_processing','grant',0)->>'status','granted','health model use needs no storage row here');
select is(pg_temp.c('health','storage_compute','grant',0)->>'error','invalid_request','health has no storage purpose in this ledger');
select is((select count(*)::int from waldo.phone_context_consents where source='health'),1,'one health row, model use only');
select is(pg_temp.c('health','model_processing','withdraw',1)->>'status','withdrawn','the owner withdraws health model use');
select is(pg_temp.p('upload','pc-owner',jsonb_build_object('request_id','req-health-001','source','health','device_id','device-0001','consent_epoch',1,'points','[]'::jsonb))->>'reason','invalid_request','nothing is uploaded under health');
select * from finish();
rollback;
