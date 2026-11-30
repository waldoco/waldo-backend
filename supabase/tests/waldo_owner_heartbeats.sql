begin;
create extension if not exists pgtap with schema extensions;
select plan(8);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');
-- Central alarm heartbeats for the fallback sweeper. Synthetic owners throughout.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.beat(owner text) returns jsonb language sql as $$
  select waldo.owner_heartbeat(owner,'{}',extract(epoch from now())::bigint,pg_temp.sig('owner.heartbeat.'||owner||'.'||md5('{}'),extract(epoch from now())::bigint)) $$;
create function pg_temp.stale(body text) returns jsonb language sql as $$
  select waldo.owner_heartbeat_stale(body,extract(epoch from now())::bigint,pg_temp.sig('owner.heartbeat_stale.'||md5(body),extract(epoch from now())::bigint)) $$;
insert into auth.users(id,email) values ('b7000000-0000-0000-0000-0000000000b7','hb1@example.invalid'),('b8000000-0000-0000-0000-0000000000b8','hb2@example.invalid');
insert into waldo.owners(id,auth_user_id,do_name,email) values ('c7000000-0000-0000-0000-0000000000c7','b7000000-0000-0000-0000-0000000000b7','hb-live','hb1@example.invalid'),
  ('c8000000-0000-0000-0000-0000000000c8','b8000000-0000-0000-0000-0000000000b8','hb-dead','hb2@example.invalid');

select throws_ok($$ select waldo.owner_heartbeat('hb-live','{}',extract(epoch from now())::bigint,'0') $$,'42501',null,'an unsigned beat is refused');
select ok(not has_function_privilege('authenticated','waldo.owner_heartbeat_stale(text,bigint,text)','execute'),'a signed-in client cannot read heartbeats');
select is(pg_temp.beat('hb-live'),'{"ok":true}'::jsonb,'an owner object reports a beat');
select is(pg_temp.beat('nobody')->>'error','not_linked','an unknown owner is not linked');
update waldo.owner_heartbeats set beat_at = now() - interval '5 minutes';
select pg_temp.beat('hb-live');
select ok((select beat_at < now() - interval '4 minutes' from waldo.owner_heartbeats),'a beat within ten minutes writes nothing');
select is((select array_agg(o->>'do_name') from jsonb_array_elements(pg_temp.stale('{"limit":10,"stale_minutes":120}')->'owners') o),array['hb-dead'],'an owner that never beat is stale; a fresh one is not');
update waldo.owner_heartbeats set beat_at = now() - interval '3 hours';
select is((select array_agg(o->>'do_name' order by o->>'do_name') from jsonb_array_elements(pg_temp.stale('{"limit":10,"stale_minutes":120}')->'owners') o),array['hb-dead','hb-live'],'an owner whose beat is older than the window is stale');
select is(pg_temp.stale('{"limit":10,"stale_minutes":1}')->>'error','invalid_request','a window under fifteen minutes is refused');
select * from finish();
rollback;
