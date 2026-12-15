-- Dollars per kind of run, so a day's spend splits into the owner's chat, the runs Waldo starts, workers and other work.
-- cost_ledger_daily takes a new kind, 'proactive': a run Waldo started (cost-rollup.ts ledgerKindOf), until now filed as 'turn'
-- beside the owner's chat. Apply before the Worker that sends it: a batch carrying an unknown kind fails the check whole.
-- cache_run_kind_daily gains usd_estimate and cache_write_1h_tokens (the one-hour share of cache_write_tokens), summed from the
-- same batch rows. admin_cost_summary's owner rows gain chat_usd, proactive_usd and worker_usd, and its run kinds gain usd and
-- cache_write_1h_tokens. Both functions keep their signatures, so their grants stand. Rollback:
-- supabase/rollback/20261215100000_waldo_cost_by_run_kind.down.sql.
alter table waldo.cost_ledger_daily drop constraint cost_ledger_daily_kind_check;
alter table waldo.cost_ledger_daily add constraint cost_ledger_daily_kind_check
  check (kind in ('turn', 'proactive', 'background', 'worker', 'heartbeat', 'eval'));

alter table waldo.cache_run_kind_daily
  add column usd_estimate numeric(16, 8) not null default 0 check (usd_estimate >= 0),
  add column cache_write_1h_tokens bigint not null default 0 check (cache_write_1h_tokens >= 0);

create or replace function waldo.cost_ledger_add(p_do_name text, p_batch text, p_rows text, p_at bigint, p_sig text) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_rows jsonb; v_count integer;
begin
  if not waldo.router_signed('cost.add.' || p_do_name || '.' || p_batch || '.' || md5(p_rows), p_at, p_sig) then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  v_owner := waldo.owner_id_for(p_do_name);
  if v_owner is null then return null; end if;
  v_rows := p_rows::jsonb;
  if jsonb_typeof(v_rows) <> 'array' or jsonb_array_length(v_rows) > 500 then
    raise exception 'cost ledger batch must be an array of at most 500 rows' using errcode = '22023';
  end if;
  insert into waldo.cost_ledger_batches (owner_id, batch_id) values (v_owner, p_batch) on conflict do nothing;
  if not found then return 0; end if;
  delete from waldo.cost_ledger_batches where owner_id = v_owner and applied_at < now() - interval '30 days';
  insert into waldo.cost_ledger_daily as ledger (owner_id, day, kind, model, calls, input_tokens, output_tokens, cached_tokens,
      cache_write_tokens, web_searches, browser_ms, sandbox_ms, broker_calls, usd_estimate)
    select v_owner, r.day, r.kind, coalesce(r.model, ''), sum(coalesce(r.calls, 0)), sum(coalesce(r.input, 0)),
      sum(coalesce(r.output, 0)), sum(coalesce(r.cached, 0)), sum(coalesce(r.cache_write, 0)), sum(coalesce(r.web_searches, 0)),
      sum(coalesce(r.browser_ms, 0)), sum(coalesce(r.sandbox_ms, 0)), sum(coalesce(r.broker_calls, 0)), sum(coalesce(r.usd, 0))
    from jsonb_to_recordset(v_rows) as r(day date, kind text, model text, calls bigint, input bigint, output bigint, cached bigint,
      cache_write bigint, web_searches bigint, browser_ms bigint, sandbox_ms bigint, broker_calls bigint, usd numeric)
    where r.day between current_date - 400 and current_date + 1
    group by r.day, r.kind, coalesce(r.model, '')
  on conflict (owner_id, day, kind, model) do update set
    calls = ledger.calls + excluded.calls,
    input_tokens = ledger.input_tokens + excluded.input_tokens,
    output_tokens = ledger.output_tokens + excluded.output_tokens,
    cached_tokens = ledger.cached_tokens + excluded.cached_tokens,
    cache_write_tokens = ledger.cache_write_tokens + excluded.cache_write_tokens,
    web_searches = ledger.web_searches + excluded.web_searches,
    browser_ms = ledger.browser_ms + excluded.browser_ms,
    sandbox_ms = ledger.sandbox_ms + excluded.sandbox_ms,
    broker_calls = ledger.broker_calls + excluded.broker_calls,
    usd_estimate = ledger.usd_estimate + excluded.usd_estimate,
    updated_at = now();
  get diagnostics v_count = row_count;
  -- The same rows, summed by run kind across every owner: no owner id is kept here. A DO that sends no run_kind counts as other.
  insert into waldo.cache_run_kind_daily as kinds (day, run_kind, calls, input_tokens, cached_tokens, cache_write_tokens,
      cache_write_1h_tokens, usd_estimate)
    select r.day, case when r.run_kind in ('chat', 'loop', 'worker', 'intake') then r.run_kind else 'other' end,
      sum(coalesce(r.calls, 0)), sum(coalesce(r.input, 0)), sum(coalesce(r.cached, 0)), sum(coalesce(r.cache_write, 0)),
      sum(coalesce(r.cache_write_1h, 0)), sum(coalesce(r.usd, 0))
    from jsonb_to_recordset(v_rows) as r(day date, run_kind text, calls bigint, input bigint, cached bigint, cache_write bigint,
      cache_write_1h bigint, usd numeric)
    where r.day between current_date - 400 and current_date + 1
    group by 1, 2
  on conflict (day, run_kind) do update set
    calls = kinds.calls + excluded.calls,
    input_tokens = kinds.input_tokens + excluded.input_tokens,
    cached_tokens = kinds.cached_tokens + excluded.cached_tokens,
    cache_write_tokens = kinds.cache_write_tokens + excluded.cache_write_tokens,
    cache_write_1h_tokens = kinds.cache_write_1h_tokens + excluded.cache_write_1h_tokens,
    usd_estimate = kinds.usd_estimate + excluded.usd_estimate;
  return v_count;
end $$;

create or replace function waldo.admin_cost_summary(p_do_name text, p_at bigint, p_sig text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_rows jsonb; v_count bigint; v_kinds jsonb;
begin
  if not waldo.router_signed('admincost.' || p_do_name, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  if not waldo.is_admin(p_do_name) then return null; end if;
  with days as (
    select l.owner_id, l.day, sum(l.usd_estimate) as usd, sum(l.calls) as calls, sum(l.input_tokens) as input_tokens, sum(l.cached_tokens) as cached_tokens,
      coalesce(sum(l.usd_estimate) filter (where l.kind = 'turn'), 0) as chat_usd,
      coalesce(sum(l.usd_estimate) filter (where l.kind = 'proactive'), 0) as proactive_usd,
      coalesce(sum(l.usd_estimate) filter (where l.kind = 'worker'), 0) as worker_usd
    from waldo.cost_ledger_daily l
    where l.day >= current_date - 29
    group by l.owner_id, l.day
  ), kept as (
    select d.*, count(*) over () as total from days d order by d.day desc, d.owner_id limit 5000
  )
  select coalesce(jsonb_agg(jsonb_build_object('owner_id', k.owner_id, 'day', k.day, 'usd', k.usd, 'calls', k.calls,
      'input_tokens', k.input_tokens, 'cached_tokens', k.cached_tokens, 'chat_usd', k.chat_usd, 'proactive_usd', k.proactive_usd,
      'worker_usd', k.worker_usd) order by k.day desc, k.owner_id), '[]'::jsonb), coalesce(max(k.total), 0)
    into v_rows, v_count from kept k;
  select coalesce(jsonb_agg(jsonb_build_object('run_kind', k.run_kind, 'calls', k.calls, 'input_tokens', k.input_tokens,
      'cached_tokens', k.cached_tokens, 'cache_write_tokens', k.cache_write_tokens, 'cache_write_1h_tokens', k.cache_write_1h_tokens,
      'usd', k.usd) order by k.run_kind), '[]'::jsonb)
    into v_kinds
    from (select c.run_kind, sum(c.calls) as calls, sum(c.input_tokens) as input_tokens, sum(c.cached_tokens) as cached_tokens,
            sum(c.cache_write_tokens) as cache_write_tokens, sum(c.cache_write_1h_tokens) as cache_write_1h_tokens, sum(c.usd_estimate) as usd
          from waldo.cache_run_kind_daily c where c.day >= current_date - 29 group by c.run_kind) k;
  return jsonb_build_object('rows', v_rows, 'truncated', v_count > 5000, 'run_kinds', v_kinds);
end $$;
