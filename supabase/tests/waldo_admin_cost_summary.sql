begin;
create extension if not exists pgtap with schema extensions;
select plan(17);
delete from vault.secrets where name = 'waldo_router_hmac';
select vault.create_secret('test-router-secret', 'waldo_router_hmac');
create function pg_temp.at() returns bigint language sql as $$ select extract(epoch from now())::bigint $$;
create function pg_temp.sig(msg text) returns text language sql as $$ select encode(extensions.hmac(pg_temp.at()::text || '.' || msg, 'test-router-secret', 'sha256'), 'hex') $$;
create function pg_temp.summary(p_do text) returns jsonb language sql as $$ select waldo.admin_cost_summary(p_do, pg_temp.at(), pg_temp.sig('admincost.' || p_do)) $$;

insert into waldo.owners (do_name, email, is_admin) values ('do-cost-admin', 'admin@test.invalid', true), ('do-cost-user', 'user@test.invalid', false);
insert into waldo.owners (do_name, email, is_admin, state) values ('do-cost-suspended', 'suspended@test.invalid', true, 'suspended');
insert into waldo.cost_ledger_daily (owner_id, day, kind, model, calls, input_tokens, output_tokens, cached_tokens, usd_estimate)
select o.id, r.day, r.kind, r.model, r.calls, r.input, r.output, r.cached, r.usd
from waldo.owners o join (values
  ('do-cost-user', current_date, 'turn', 'model-a', 3, 1000, 50, 400, 0.25),
  ('do-cost-user', current_date, 'heartbeat', 'model-b', 1, 200, 10, 0, 0.05),
  ('do-cost-user', current_date - 29, 'turn', 'model-a', 2, 500, 20, 100, 0.10),
  ('do-cost-user', current_date - 30, 'turn', 'model-a', 9, 9000, 90, 900, 9.00),
  ('do-cost-admin', current_date - 1, 'turn', 'model-a', 1, 100, 5, 0, 0.01),
  ('do-cost-admin', current_date - 1, 'proactive', 'model-a', 1, 100, 5, 0, 0.02),
  ('do-cost-admin', current_date - 1, 'worker', '', 0, 0, 0, 0, 0.03)
) as r(do_name, day, kind, model, calls, input, output, cached, usd) on r.do_name = o.do_name;

select is(pg_temp.summary('do-cost-user'), null, 'a normal owner sees no spend');
select is(pg_temp.summary('do-missing'), null, 'an unknown DO sees no spend');
select throws_ok($$ select waldo.admin_cost_summary('do-cost-admin', pg_temp.at(), 'forged') $$, '42501', 'unsigned router call', 'a forged call is refused');
select throws_ok($$ select waldo.admin_cost_summary('do-cost-admin', pg_temp.at(), pg_temp.sig('admin.do-cost-admin')) $$, '42501', 'unsigned router call', 'the admin overview signature does not open spend');

select is(pg_temp.summary('do-cost-suspended'), null, 'a suspended admin sees no spend');
select throws_ok($$ select waldo.admin_cost_summary('do-cost-admin', pg_temp.at() - 301,
  encode(extensions.hmac((pg_temp.at() - 301)::text || '.admincost.do-cost-admin', 'test-router-secret', 'sha256'), 'hex')) $$,
  '42501', 'unsigned router call', 'a correctly signed call older than 300 seconds is refused');
select is(jsonb_array_length(pg_temp.summary('do-cost-admin')->'rows'), 3, 'the admin gets one row per owner per day in the window');
select is(pg_temp.summary('do-cost-admin')->'truncated', 'false'::jsonb, 'a small ledger is not truncated');
select is((select r from jsonb_array_elements(pg_temp.summary('do-cost-admin')->'rows') r
  where r->>'owner_id' = (select id::text from waldo.owners where do_name = 'do-cost-user') and r->>'day' = current_date::text),
  jsonb_build_object('owner_id', (select id from waldo.owners where do_name = 'do-cost-user'), 'day', current_date, 'usd', 0.30, 'calls', 4, 'input_tokens', 1200, 'cached_tokens', 400,
    'chat_usd', 0.25, 'proactive_usd', 0, 'worker_usd', 0),
  'a day sums every kind and model, and carries only owner, day, usd, calls, input and cached tokens and dollars by kind');
select is((select jsonb_build_array(r->'usd', r->'chat_usd', r->'proactive_usd', r->'worker_usd') from jsonb_array_elements(pg_temp.summary('do-cost-admin')->'rows') r
  where r->>'owner_id' = (select id::text from waldo.owners where do_name = 'do-cost-admin')),
  '[0.06, 0.01, 0.02, 0.03]'::jsonb, 'an owner''s day splits into chat, Waldo''s own runs and workers');
insert into waldo.cache_run_kind_daily (day, run_kind, calls, input_tokens, cached_tokens, cache_write_tokens, cache_write_1h_tokens, usd_estimate)
values (current_date - 2, 'loop', 2, 30000, 8000, 12000, 7000, 0.5) on conflict (day, run_kind) do update set calls = excluded.calls,
  input_tokens = excluded.input_tokens, cached_tokens = excluded.cached_tokens, cache_write_tokens = excluded.cache_write_tokens,
  cache_write_1h_tokens = excluded.cache_write_1h_tokens, usd_estimate = excluded.usd_estimate;
select is((select jsonb_build_array(k->'cache_write_1h_tokens', k->'usd') from jsonb_array_elements(pg_temp.summary('do-cost-admin')->'run_kinds') k where k->>'run_kind' = 'loop'),
  (select jsonb_build_array(sum(cache_write_1h_tokens), sum(usd_estimate)) from waldo.cache_run_kind_daily where run_kind = 'loop' and day >= current_date - 29),
  'each run kind carries its dollars and one-hour writes over the window');
select is((select count(*) from jsonb_array_elements(pg_temp.summary('do-cost-admin')->'rows') r where (r->>'day')::date = current_date - 29), 1::bigint, 'the 30th day back is in the window');
select is((select count(*) from jsonb_array_elements(pg_temp.summary('do-cost-admin')->'rows') r where (r->>'day')::date < current_date - 29), 0::bigint, 'older days are left out');

select ok((select relforcerowsecurity from pg_class where oid = 'waldo.cost_ledger_daily'::regclass), 'row level security on the ledger stays forced');
select ok((select prosecdef from pg_proc where oid = 'waldo.admin_cost_summary(text,bigint,text)'::regprocedure), 'the summary runs as security definer');
select is(has_function_privilege('anon', 'waldo.admin_cost_summary(text,bigint,text)', 'execute'), true, 'the signed runtime can call the summary');
select is(has_function_privilege('authenticated', 'waldo.admin_cost_summary(text,bigint,text)', 'execute'), has_function_privilege('authenticated', 'waldo.admin_overview(text,bigint,text)', 'execute'), 'signed-in users hold the same grant on the summary as on the admin overview');
select * from finish();
rollback;
