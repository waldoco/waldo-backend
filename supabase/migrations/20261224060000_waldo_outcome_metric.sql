-- The measure Waldo's own spend is judged by: dollars per message the owner acted on. run_outcome_daily holds what the runs Waldo
-- started cost by how they ended and what they were about; message_outcome_daily holds what came after each message they sent.
-- Counts and dollars only. The owner's DO is the only writer: it sends whole UTC days over the signed router rail, so a repeated
-- send replaces a day and never adds to it. outcome_metric_daily joins both to the cost ledger.
-- Apply before the Worker that sends it. Rollback: supabase/rollback/20261224060000_waldo_outcome_metric.down.sql.
create table waldo.run_outcome_daily (
  owner_id uuid not null references waldo.owners (id) on delete cascade,
  day date not null,
  result text not null check (result in ('sent', 'silent', 'held', 'failed')),
  topics text not null check (topics in ('', 'calendar', 'health', 'mail', 'calendar+health', 'calendar+mail', 'health+mail', 'calendar+health+mail')),
  runs bigint not null check (runs >= 0),
  usd_estimate numeric(16, 8) not null check (usd_estimate >= 0),
  updated_at timestamptz not null default now(),
  primary key (owner_id, day, result, topics)
);
create index run_outcome_daily_day on waldo.run_outcome_daily (day);
alter table waldo.run_outcome_daily enable row level security;
alter table waldo.run_outcome_daily force row level security;

create table waldo.message_outcome_daily (
  owner_id uuid not null references waldo.owners (id) on delete cascade,
  day date not null,
  sent bigint not null check (sent >= 0),
  answered bigint not null check (answered >= 0),
  opened bigint not null check (opened >= 0),
  nothing bigint not null check (nothing >= 0),
  waiting bigint not null check (waiting >= 0),
  updated_at timestamptz not null default now(),
  primary key (owner_id, day),
  check (sent = answered + opened + nothing + waiting)
);
create index message_outcome_daily_day on waldo.message_outcome_daily (day);
alter table waldo.message_outcome_daily enable row level security;
alter table waldo.message_outcome_daily force row level security;
revoke all on table waldo.run_outcome_daily, waldo.message_outcome_daily from public, anon, authenticated;

-- p_rows is text, as in cost_ledger_add: its md5 rides the signed message. Returns the rows written, or null for an unknown DO.
create function waldo.outcome_days_set(p_do_name text, p_rows text, p_at bigint, p_sig text) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_rows jsonb; v_runs integer; v_messages integer;
begin
  if not waldo.router_signed('outcome.days.' || p_do_name || '.' || md5(p_rows), p_at, p_sig) then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  v_owner := waldo.owner_id_for(p_do_name);
  if v_owner is null then return null; end if;
  v_rows := p_rows::jsonb;
  if jsonb_typeof(v_rows -> 'runs') is distinct from 'array' or jsonb_typeof(v_rows -> 'messages') is distinct from 'array'
    or jsonb_array_length(v_rows -> 'runs') + jsonb_array_length(v_rows -> 'messages') > 500 then
    raise exception 'outcome days must be two arrays of at most 500 rows' using errcode = '22023';
  end if;
  insert into waldo.run_outcome_daily (owner_id, day, result, topics, runs, usd_estimate)
    select v_owner, r.day, r.result, r.topics, r.runs, r.usd
    from jsonb_to_recordset(v_rows -> 'runs') as r(day date, result text, topics text, runs bigint, usd numeric)
    where r.day between current_date - 400 and current_date + 1
  on conflict (owner_id, day, result, topics) do update set
    runs = excluded.runs, usd_estimate = excluded.usd_estimate, updated_at = now();
  get diagnostics v_runs = row_count;
  insert into waldo.message_outcome_daily (owner_id, day, sent, answered, opened, nothing, waiting)
    select v_owner, m.day, m.sent, m.answered, m.opened, m.nothing, m.waiting
    from jsonb_to_recordset(v_rows -> 'messages') as m(day date, sent bigint, answered bigint, opened bigint, nothing bigint, waiting bigint)
    where m.day between current_date - 400 and current_date + 1
  on conflict (owner_id, day) do update set
    sent = excluded.sent, answered = excluded.answered, opened = excluded.opened, nothing = excluded.nothing, waiting = excluded.waiting,
    updated_at = now();
  get diagnostics v_messages = row_count;
  return v_runs + v_messages;
end $$;
revoke all on function waldo.outcome_days_set(text, text, bigint, text) from public;
grant execute on function waldo.outcome_days_set(text, text, bigint, text) to anon;

-- One row per owner and UTC day. own_usd is every dollar the owner's own messages did not ask for. A run about two things counts
-- in both topic columns, so the topic columns can add to more than own_usd. Sum the columns over a period before dividing:
-- cost per message acted on = sum(own_usd) / sum(answered + opened); silent share = sum(silent_usd) / sum(own_usd).
create view waldo.outcome_metric_daily with (security_invoker = true) as
  with spend as (
    select owner_id, day, sum(usd_estimate) as total_usd, coalesce(sum(usd_estimate) filter (where kind <> 'turn'), 0) as own_usd
    from waldo.cost_ledger_daily group by owner_id, day
  ), runs as (
    select owner_id, day, sum(r.runs) as runs, coalesce(sum(r.runs) filter (where result = 'silent'), 0) as silent_runs,
      coalesce(sum(usd_estimate) filter (where result = 'silent'), 0) as silent_usd,
      coalesce(sum(usd_estimate) filter (where topics like '%health%'), 0) as health_usd,
      coalesce(sum(usd_estimate) filter (where topics like '%mail%'), 0) as mail_usd,
      coalesce(sum(usd_estimate) filter (where topics like '%calendar%'), 0) as calendar_usd
    from waldo.run_outcome_daily r group by owner_id, day
  )
  select owner_id, day, coalesce(s.total_usd, 0) as total_usd, coalesce(s.own_usd, 0) as own_usd,
    coalesce(r.runs, 0) as runs, coalesce(r.silent_runs, 0) as silent_runs, coalesce(r.silent_usd, 0) as silent_usd,
    coalesce(r.health_usd, 0) as health_usd, coalesce(r.mail_usd, 0) as mail_usd, coalesce(r.calendar_usd, 0) as calendar_usd,
    coalesce(m.sent, 0) as sent, coalesce(m.answered, 0) as answered, coalesce(m.opened, 0) as opened,
    coalesce(m.nothing, 0) as nothing, coalesce(m.waiting, 0) as waiting
  from spend s full join runs r using (owner_id, day) full join waldo.message_outcome_daily m using (owner_id, day);
revoke all on table waldo.outcome_metric_daily from public, anon, authenticated;
