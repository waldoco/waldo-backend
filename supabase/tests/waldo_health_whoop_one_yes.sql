begin;
create extension if not exists pgtap with schema extensions;
select plan(12);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- Health contract revision 25: WHOOP's consent copy 7, copy 6 asked as one yes. Every value here is synthetic.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.grant_body(rid text,src text,purpose text,ver int) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source',src,'purpose',purpose,'version',ver,'expected_epoch',0,'age_attested_18_plus',true) $$;

insert into auth.users(id,email) values ('e1000000-0000-0000-0000-0000000000e1','whoop-seven@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('e3000000-0000-0000-0000-0000000000e3','e1000000-0000-0000-0000-0000000000e1','whoop-seven','whoop-seven@example.invalid');

select is(pg_temp.h('consent_grant','whoop-seven',pg_temp.grant_body('seven-a7-0001','apple','storage_compute',7))->>'error','invalid_request','a device grant on WHOOP''s copy 7 is refused');
select is(pg_temp.h('consent_grant','whoop-seven',pg_temp.grant_body('seven-g8-0001','whoop','storage_compute',8))->>'error','invalid_request','a WHOOP grant on a copy past 7 is refused');
select is(pg_temp.h('consent_grant','whoop-seven',pg_temp.grant_body('seven-gs-0001','whoop','storage_compute',7))->'consent'->>'version','7','a WHOOP storage grant on copy 7 is stored on copy 7');
select is(pg_temp.h('consent_grant','whoop-seven',pg_temp.grant_body('seven-gm-0001','whoop','model_processing',7))->'consent'->>'status','granted','and model use on copy 7 is granted on top of it');
-- Copy 7 stores what copy 6 stores: WHOOP's own scores and the whole history.
select is((select waldo.health_raw_horizon('e3000000-0000-0000-0000-0000000000e3','whoop')),'-infinity'::timestamptz,'a copy-7 storage grant keeps the whole WHOOP history');
select is((select count(*)::int from waldo.health_consents c where c.owner_id='e3000000-0000-0000-0000-0000000000e3' and c.source='whoop' and c.withdrawn_at is null),2,'both WHOOP grants are live');
select is(pg_temp.h('consent_list','whoop-seven')->'consents' @> '[{"source":"whoop","purpose":"model_processing","version":7,"status":"granted"}]'::jsonb,true,'the list reads both grants back on copy 7');

-- The one-yes route's own sequence, after a yes taken back on copy 6: read the list once, grant storage on the epoch it shows, then model
-- use on the epoch that same read showed, with the route's md5 request ids. A storage grant must not move the model-use row's epoch.
insert into auth.users(id,email) values ('e1000000-0000-0000-0000-0000000000e2','whoop-again@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('e3000000-0000-0000-0000-0000000000e4','e1000000-0000-0000-0000-0000000000e2','whoop-again','whoop-again@example.invalid');
select is(pg_temp.h('consent_grant','whoop-again',pg_temp.grant_body('again-s6-0001','whoop','storage_compute',6))->'consent'->>'version','6','a copy-6 storage grant is still taken');
select is(pg_temp.h('consent_grant','whoop-again',pg_temp.grant_body('again-m6-0001','whoop','model_processing',6))->'consent'->>'status','granted','and a copy-6 model grant on top of it');
select is(pg_temp.h('consent_withdraw','whoop-again',jsonb_build_object('request_id','again-w6-0001','source','whoop','purpose','storage_compute','expected_epoch',1))->'consent'->>'status','withdrawn','taking back storage withdraws the copy-6 yes');
create temp table before_both as select e->>'purpose' as purpose, (e->>'epoch')::int as epoch
  from jsonb_array_elements(pg_temp.h('consent_list','whoop-again')->'consents') e where e->>'source'='whoop';
select is(pg_temp.h('consent_grant','whoop-again',jsonb_build_object('request_id',md5('both-0001:storage_compute'),'source','whoop','purpose','storage_compute','version',7,
  'expected_epoch',(select epoch from before_both where purpose='storage_compute'),'age_attested_18_plus',true))->'consent'->>'status','granted','the one yes grants storage on the epoch it read, with an md5 request id');
select is(pg_temp.h('consent_grant','whoop-again',jsonb_build_object('request_id',md5('both-0001:model_processing'),'source','whoop','purpose','model_processing','version',7,
  'expected_epoch',(select epoch from before_both where purpose='model_processing'),'age_attested_18_plus',true))->'consent'->>'status','granted','and model use on the epoch the same read showed');
select * from finish();
rollback;
