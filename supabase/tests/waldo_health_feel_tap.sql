begin;
create extension if not exists pgtap with schema extensions;
select plan(15);
delete from vault.secrets where name = 'waldo_router_hmac';
select vault.create_secret('test-router-secret', 'waldo_router_hmac');
-- The feel tap: 1 to 5, kept only under live health storage consent, the day's latest read back, never another owner's.
-- Synthetic owners and taps throughout.
create function pg_temp.at() returns bigint language sql as $$ select extract(epoch from now())::bigint $$;
create function pg_temp.sig(msg text) returns text language sql as $$ select encode(extensions.hmac(pg_temp.at()::text || '.' || msg, 'test-router-secret', 'sha256'), 'hex') $$;
create function pg_temp.tap(owner text, body text) returns bigint language sql as $$ select waldo.health_feel_add(owner, body, pg_temp.at(), pg_temp.sig('health.feel_add.' || owner || '.' || md5(body))) $$;
create function pg_temp.read(owner text, body text) returns jsonb language sql as $$ select waldo.health_feel_read(owner, body, pg_temp.at(), pg_temp.sig('health.feel_read.' || owner || '.' || md5(body))) $$;
create function pg_temp.taps(owner text) returns int language sql as $$ select count(*)::int from waldo.health_logs l join waldo.owners o on o.id = l.owner_id where o.do_name = owner and l.kind = 'feel' $$;
insert into waldo.owners (do_name, email) values ('do-feel', 'feel@test.invalid'), ('do-nofeel', 'nofeel@test.invalid'), ('do-other', 'other@test.invalid');
with c as (insert into waldo.health_consents (owner_id, source, purpose, version, age_attested_18_plus)
  select id, 'apple', 'storage_compute', 1, true from waldo.owners where do_name in ('do-feel', 'do-other') returning id, owner_id)
insert into waldo.health_scopes (owner_id, source, purpose, epoch, consent_id) select owner_id, 'apple', 'storage_compute', 1, id from c;

select is(has_function_privilege('anon', 'waldo.health_feel_add(text, text, bigint, text)', 'execute'), true, 'the runtime key can add a tap (signature still required)');
select is(has_function_privilege('service_role', 'waldo.health_feel_add(text, text, bigint, text)', 'execute'), false, 'service role is not granted it');
select throws_ok($$ select waldo.health_feel_add('do-feel', '{"value":3,"day":"2026-11-30","at":"2026-11-30T08:00:00Z"}', pg_temp.at(), 'forged') $$, '42501', 'unsigned router call', 'a forged signature is refused');
select ok(pg_temp.tap('do-feel', '{"value":2,"day":"2026-11-30","at":"2026-11-30T08:00:00Z"}') > 0, 'a signed tap under storage consent is stored');
select ok(pg_temp.tap('do-feel', '{"value":4,"day":"2026-11-30","at":"2026-11-30T13:00:00Z"}') > 0, 'a later tap the same day is stored too');
select is(pg_temp.tap('do-feel', '{"value":0,"day":"2026-11-30","at":"2026-11-30T14:00:00Z"}'), -1::bigint, '0 is refused');
select is(pg_temp.tap('do-feel', '{"value":6,"day":"2026-11-30","at":"2026-11-30T14:00:00Z"}'), -1::bigint, '6 is refused');
select is(pg_temp.tap('do-feel', '{"value":2.5,"day":"2026-11-30","at":"2026-11-30T14:00:00Z"}'), -1::bigint, 'a fraction is refused');
select is(pg_temp.tap('do-feel', '{"value":3,"day":"2026-11-30","at":"not a time"}'), -1::bigint, 'a time that is not one is refused without a raw database error');
select is(pg_temp.taps('do-feel'), 2, 'and nothing refused was stored');
select is(pg_temp.tap('do-nofeel', '{"value":3,"day":"2026-11-30","at":"2026-11-30T08:00:00Z"}'), 0::bigint, 'without health storage consent a tap is refused with 0');
select is(pg_temp.taps('do-nofeel'), 0, 'and nothing is written');
select is(pg_temp.read('do-feel', '{"day":"2026-11-30"}'), '{"value":4,"at":"2026-11-30T13:00:00Z"}'::jsonb, 'the read gives the day''s latest tap');
select is(pg_temp.read('do-other', '{"day":"2026-11-30"}'), '{"value":null}'::jsonb, 'never another owner''s tap');
select is(pg_temp.read('do-feel', '{"day":"2026-11-29"}'), '{"value":null}'::jsonb, 'and only that day''s');

select * from finish();
rollback;
