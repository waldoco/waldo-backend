begin;
create extension if not exists pgtap with schema extensions;
select plan(18);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- The night fact NIGHT_RULE reads: whether now is inside the owner's usual sleep, from their recent nights, as a yes, a no or
-- null. No time, duration or count leaves. Synthetic owners and nights throughout, placed around the moment the test runs.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.h(op text,owner text,body jsonb default '{}') returns jsonb language plpgsql as $$
declare t text:=body::text; a bigint:=extract(epoch from now())::bigint; r jsonb;
begin
  execute format('select waldo.%I($1,$2,$3,$4)','health_'||op) into r using owner,t,a,pg_temp.sig('health.'||op||'.'||owner||'.'||md5(t),a);
  return r;
end $$;
create function pg_temp.grant_body(rid text,purpose text) returns jsonb language sql as $$
  select jsonb_build_object('request_id',rid,'source','apple','purpose',purpose,'version',2,'expected_epoch',0,'age_attested_18_plus',true) $$;
-- Nights on each of the last n days, starting `from_h` hours from now and lasting `hours`, at UTC offset zero.
create function pg_temp.nights(owner_id uuid,n int,from_h numeric,hours numeric) returns void language sql as $$
  insert into waldo.health_samples(owner_id,source,signal,sample_id,revision,epoch,day,start_at,end_at,utc_offset_minutes,payload)
  select owner_id,'apple','sleep_duration','night-'||g,1,1,(now() - make_interval(days => g) + make_interval(secs => from_h*3600))::date,
    now() - make_interval(days => g) + make_interval(secs => from_h*3600), now() - make_interval(days => g) + make_interval(secs => (from_h+hours)*3600), 0,
    '{"value":1}'::jsonb
  from generate_series(1,n) g $$;

insert into auth.users(id,email) values ('e1000000-0000-0000-0000-0000000000e1','night@example.invalid'), ('e2000000-0000-0000-0000-0000000000e2','day@example.invalid'),
  ('e3000000-0000-0000-0000-0000000000e3','few@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values
  ('e4000000-0000-0000-0000-0000000000e4','e1000000-0000-0000-0000-0000000000e1','night-owner','night@example.invalid'),
  ('e5000000-0000-0000-0000-0000000000e5','e2000000-0000-0000-0000-0000000000e2','day-owner','day@example.invalid'),
  ('e6000000-0000-0000-0000-0000000000e6','e3000000-0000-0000-0000-0000000000e3','few-owner','few@example.invalid');

select has_function('waldo','health_night_read',array['text','text','bigint','text'],'the night read exists with the router-signed signature');
select ok(not has_function_privilege('authenticated','waldo.health_night_read(text,text,bigint,text)','execute'),'a signed-in client cannot call it directly');
select ok(has_function_privilege('anon','waldo.health_night_read(text,text,bigint,text)','execute'),'the Worker reaches it as its siblings are reached');
select throws_ok($$ select waldo.health_night_read('night-owner','{"timezone":"UTC"}',extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned call is refused');
select is(pg_temp.h('night_read','nobody','{"timezone":"UTC"}'),'{"error":"not_linked"}'::jsonb,'an unknown owner object is not linked');
select is((select count(*)::int from unnest(array['{}'::jsonb,'"UTC"','{"timezone":7}','{"timezone":"Mars/Olympus"}','{"timezone":"UTC","owner":"day-owner"}']) bad
  where pg_temp.h('night_read','night-owner',bad)->>'error' = 'invalid_request'),5,'a missing, unknown or extra key, or a zone that does not exist, is refused');

-- The answer becomes words a model reads, so it needs live storage and model consent on the same source, as the health tool does.
select pg_temp.nights('e4000000-0000-0000-0000-0000000000e4',7,-1,8);
select is(pg_temp.h('night_read','night-owner','{"timezone":"UTC"}'),'{"night":null}'::jsonb,'without storage consent the answer is null');
select is(pg_temp.h('consent_grant','night-owner',pg_temp.grant_body('grant-n-storage1','storage_compute'))->'consent'->>'status','granted','the owner grants storage');
select is(pg_temp.h('night_read','night-owner','{"timezone":"UTC"}'),'{"night":null}'::jsonb,'storage without model consent is still null');
select is(pg_temp.h('consent_grant','night-owner',pg_temp.grant_body('grant-n-model1','model_processing'))->'consent'->>'status','granted','the owner grants model processing');
select is(pg_temp.h('night_read','night-owner','{"timezone":"UTC"}'),'{"night":true}'::jsonb,'now inside the usual night is night');

select is(pg_temp.h('consent_grant','day-owner',pg_temp.grant_body('grant-n-storage2','storage_compute'))->'consent'->>'status','granted','another owner grants storage');
select is(pg_temp.h('consent_grant','day-owner',pg_temp.grant_body('grant-n-model2','model_processing'))->'consent'->>'status','granted','and model processing');
select pg_temp.nights('e5000000-0000-0000-0000-0000000000e5',7,3,7);
select is(pg_temp.h('night_read','day-owner','{"timezone":"UTC"}'),'{"night":false}'::jsonb,'now before the usual night is not night');

select is(pg_temp.h('consent_grant','few-owner',pg_temp.grant_body('grant-n-storage3','storage_compute'))->'consent'->>'status','granted','a third owner grants storage');
select is(pg_temp.h('consent_grant','few-owner',pg_temp.grant_body('grant-n-model3','model_processing'))->'consent'->>'status','granted','and model processing');
select pg_temp.nights('e6000000-0000-0000-0000-0000000000e6',4,-1,8);
select is(pg_temp.h('night_read','few-owner','{"timezone":"UTC"}'),'{"night":null}'::jsonb,'fewer than five nights is null');

select is((select array_agg(k) from jsonb_object_keys(pg_temp.h('night_read','night-owner','{"timezone":"Asia/Kolkata"}')) k),array['night'],
  'the answer carries the yes or no alone: no time, duration or count');
select * from finish();
rollback;
