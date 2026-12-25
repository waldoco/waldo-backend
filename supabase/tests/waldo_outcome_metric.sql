begin;
create extension if not exists pgtap with schema extensions;
select plan(20);
delete from vault.secrets where name = 'waldo_router_hmac';
select vault.create_secret('test-router-secret', 'waldo_router_hmac');
create function pg_temp.at() returns bigint language sql as $$ select extract(epoch from now())::bigint $$;
create function pg_temp.sig(msg text) returns text language sql as $$ select encode(extensions.hmac(pg_temp.at()::text || '.' || msg, 'test-router-secret', 'sha256'), 'hex') $$;
create function pg_temp.days(do_name text, rows text) returns integer language sql as $$
  select waldo.outcome_days_set(do_name, rows, pg_temp.at(), pg_temp.sig('outcome.days.' || do_name || '.' || md5(rows))) $$;
create function pg_temp.run(result text, topics text, runs int, usd numeric) returns jsonb language sql as $$
  select jsonb_build_object('day', current_date, 'result', result, 'topics', topics, 'runs', runs, 'usd', usd) $$;
create function pg_temp.body(runs jsonb, messages jsonb) returns text language sql as $$ select jsonb_build_object('runs', runs, 'messages', messages)::text $$;
insert into waldo.owners (id, do_name) values ('10000000-0000-0000-0000-0000000000d1', 'do-outcome'), ('10000000-0000-0000-0000-0000000000d2', 'do-outcome-quiet');

select is(has_function_privilege('anon', 'waldo.outcome_days_set(text, text, bigint, text)', 'execute'), true, 'the runtime key can send (signature still required)');
select is(has_function_privilege('authenticated', 'waldo.outcome_days_set(text, text, bigint, text)', 'execute'), false, 'a signed-in user is not granted the RPC');
select is((select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'waldo' and c.relname in ('run_outcome_daily', 'message_outcome_daily') and c.relrowsecurity and c.relforcerowsecurity), 2, 'both tables force row level security');
select is(has_table_privilege('anon', 'waldo.outcome_metric_daily', 'select') or has_table_privilege('authenticated', 'waldo.outcome_metric_daily', 'select')
  or has_table_privilege('anon', 'waldo.run_outcome_daily', 'select') or has_table_privilege('authenticated', 'waldo.message_outcome_daily', 'select'), false, 'no client role reads the counts');

select throws_ok($$ select waldo.outcome_days_set('do-outcome', '{"runs":[],"messages":[]}', pg_temp.at(), 'badsig') $$, '42501', 'unsigned router call', 'an unsigned send is rejected');
select throws_ok($$ select waldo.outcome_days_set('do-outcome', '{"runs":[],"messages":[1]}', pg_temp.at(), pg_temp.sig('outcome.days.do-outcome.' || md5('{"runs":[],"messages":[]}'))) $$,
  '42501', 'unsigned router call', 'a signature over other rows is rejected');
select is(pg_temp.days('do-unknown', '{"runs":[],"messages":[]}'), null, 'an unknown DO writes nothing');
select throws_ok($$ select pg_temp.days('do-outcome', '{"runs":[]}') $$, '22023', null, 'a send without both arrays is rejected');

select is(pg_temp.days('do-outcome', pg_temp.body(jsonb_build_array(pg_temp.run('silent', 'mail', 3, 0.30)), '[]')), 1, 'a day is written');
select is(pg_temp.days('do-outcome', pg_temp.body(jsonb_build_array(pg_temp.run('silent', 'mail', 4, 0.40), pg_temp.run('sent', 'calendar+health', 1, 0.20)),
  jsonb_build_array(jsonb_build_object('day', current_date, 'sent', 4, 'answered', 1, 'opened', 1, 'nothing', 2, 'waiting', 0)))), 3, 'the whole day is sent again with more in it');
select is((select array[runs, usd_estimate] from waldo.run_outcome_daily where owner_id = '10000000-0000-0000-0000-0000000000d1' and result = 'silent'), array[4, 0.40]::numeric[], 'a later send replaces the day, never adds to it');
select throws_ok($$ select pg_temp.days('do-outcome', pg_temp.body(jsonb_build_array(pg_temp.run('silent', 'sleep', 1, 0)), '[]')) $$, '23514', null, 'an unknown topic is rejected');
select throws_ok($$ select pg_temp.days('do-outcome', pg_temp.body('[]', jsonb_build_array(jsonb_build_object('day', current_date, 'sent', 5, 'answered', 1, 'opened', 0, 'nothing', 0, 'waiting', 0)))) $$, '23514', null, 'message counts must add up');

select is((select unseen from waldo.message_outcome_daily where owner_id = '10000000-0000-0000-0000-0000000000d1'), 0::bigint, 'a Worker that sends no unseen count writes 0');
select pg_temp.days('do-outcome', pg_temp.body('[]', jsonb_build_array(jsonb_build_object('day', current_date, 'sent', 4, 'answered', 1, 'opened', 1, 'nothing', 2, 'waiting', 0, 'unseen', 1))));
select is((select array[nothing, unseen] from waldo.outcome_metric_daily where owner_id = '10000000-0000-0000-0000-0000000000d1'), array[2, 1]::bigint[], 'unseen messages are counted inside the ones nothing shows after');
select throws_ok($$ select pg_temp.days('do-outcome', pg_temp.body('[]', jsonb_build_array(jsonb_build_object('day', current_date, 'sent', 1, 'answered', 1, 'opened', 0, 'nothing', 0, 'waiting', 0, 'unseen', 1)))) $$, '23514', null, 'a message something shows after is never unseen');

insert into waldo.cost_ledger_daily (owner_id, day, kind, model, calls, usd_estimate) values
  ('10000000-0000-0000-0000-0000000000d1', current_date, 'proactive', 'm', 9, 0.60), ('10000000-0000-0000-0000-0000000000d1', current_date, 'worker', 'm', 1, 0.20),
  ('10000000-0000-0000-0000-0000000000d1', current_date, 'turn', 'm', 1, 0.50), ('10000000-0000-0000-0000-0000000000d2', current_date, 'proactive', 'm', 1, 0.10);
select is((select array[total_usd, own_usd, silent_usd, health_usd, mail_usd, calendar_usd] from waldo.outcome_metric_daily where owner_id = '10000000-0000-0000-0000-0000000000d1'),
  array[1.30, 0.80, 0.40, 0.20, 0.40, 0.20]::numeric[], 'the metric splits the day: own spend leaves out the owner''s messages, and a run about two things counts in both');
select is((select own_usd / (answered + opened) from waldo.outcome_metric_daily where owner_id = '10000000-0000-0000-0000-0000000000d1'), 0.40::numeric, 'spend per message acted on');
select is((select array[own_usd, runs, sent] from waldo.outcome_metric_daily where owner_id = '10000000-0000-0000-0000-0000000000d2'), array[0.10, 0, 0]::numeric[], 'an owner with spend and no message still has a row');

delete from waldo.owners where id = '10000000-0000-0000-0000-0000000000d1';
select is((select count(*)::int from waldo.outcome_metric_daily where owner_id = '10000000-0000-0000-0000-0000000000d1'), 0, 'deleting the owner removes their counts');
select * from finish();
rollback;
