# Observability

Two tiers.

## 1. Dev loop logs (built)

Every owner turn writes one JSON line per hop, all with the same trace id (`tg-<update_id>`), a duration in ms, `ok`, and the error message when a hop fails. Hops: `pickup`, `receipt`, `typing`, `choose_reaction`, `joined_path`, `respond`, `send`, `resolved` or `failed`, `turn`, then `memory` when the background memory update finishes. Source: `packages/runtime/src/channels/telegram-listener.ts`.

Where to read them:

- Local runner: stdout of `scripts/telegram-listener-run.ts`, which also logs each update's field names and every poll error.
- Staging Worker: `npx wrangler tail waldo-runtime-staging --format json` from `packages/runtime`.

Secrets never appear in these logs. Bot tokens are redacted in error text.

## 2. Observability service (built, off until keys are set)

[Langfuse](https://langfuse.com/) for traces, model calls, costs and evaluations across turns. The owner chose Langfuse Cloud over [self-hosting](https://langfuse.com/self-hosting). It needs its own project keys, stored as Worker secrets and in the local env file, never in the repo. The per-hop trace ids above map onto Langfuse traces and spans.

Instrumentation follows [OpenTelemetry](https://opentelemetry.io/) for traces and metrics, so the pipeline stays vendor-neutral. Langfuse Cloud is the LLM-facing backend and accepts OTLP traces on its [`/api/public/otel` endpoint](https://langfuse.com/integrations/native/opentelemetry). Other OTel backends can be added without touching the runtime.

`packages/runtime/src/observability/otlp-turns.ts` exports each owner turn as one OTLP trace, following Langfuse's [attribute mapping](https://langfuse.com/integrations/native/opentelemetry#property-mapping). It turns on when `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` are Worker secrets. A failed export logs an `otlp_export` hop and never affects the reply. Message text is off by default and exported only when `LANGFUSE_CAPTURE_TEXT=true` (see Text capture below). Worker logs never carry text.

### Trace schema (version 1)

Dashboards and evals depend on these names. Change them only by bumping `TRACE_SCHEMA_VERSION` and noting it here.

Trace level, set on the root span:

| Field | Value | Source |
| --- | --- | --- |
| name | `<channel>.turn`, e.g. `telegram.turn` | `langfuse.trace.name` |
| userId | `telegram:<owner telegram id>` | `langfuse.user.id` |
| sessionId | `telegram-dm:<owner telegram id>` | `langfuse.session.id` |
| environment | `WALDO_ENVIRONMENT` var (`staging`, `production`; `development` if unset) | `langfuse.environment` on every span |
| release, version | `WALDO_RELEASE` var, the deployed commit SHA | `langfuse.release`, `langfuse.version` |
| tags | `channel:<channel>` plus `feature:<area>` for every area with a hop in the turn | `langfuse.trace.tags` |
| metadata.schema_version | `TURN_EVENT_SCHEMA_VERSION` (currently `14`) | filterable |
| metadata.channel | `telegram` | filterable |
| metadata.trace_key | runtime trace id (`tg-<update id>`), joins Langfuse to Worker logs | filterable |
| metadata.outcome | `answered` or `failed` | filterable |
| metadata.model_calls, tokens_input, tokens_output, cost_usd | totals for model calls finished before the reply | filterable |

Late hops (the background `memory` edit) join the same trace and add their own `feature:` tag.

Observation level, on every child span: name is the hop, `metadata.hop`, `metadata.feature`, `metadata.trace_key`, optional `metadata.detail` (for `memory`, the files changed), and status (error message on failure, level ERROR).

Feature areas and observation types live in `HOPS`. The root span is type `agent`. Current map:

| Feature | Hop (type) |
| --- | --- |
| channel | `pickup` (span), `typing`, `progress`, `send` (tool) |
| reactions | `receipt`, `resolved` (tool), `choose_reaction` (chain), `llm_reaction` (generation) |
| reply | `respond`, `joined_path` (chain), `llm_reply` (generation) |
| memory | `memory` (chain), `llm_memory` (generation) |
| other | any hop not yet mapped (span) |

### Text capture

`LANGFUSE_CAPTURE_TEXT=true` (a Worker var) exports text for the owner's own project:
- the root span: input is the user message, output is the reply;
- each `llm_*` generation: input is the system prompt and user content as a message array, output is the model text, or `{ reasoning, text }` when the model returned a reasoning summary (OpenAI `reasoning.summary: auto`).

The owner turned this on for staging on 2026-09-23 to read model inputs, thinking and outputs. Unset or any other value exports no text, which is the default for every other environment and user. Flip it off with `--var LANGFUSE_CAPTURE_TEXT:false` on deploy.

Adding a feature: name its hops `snake_case`, add them to `HOPS` with the most specific type, add a row here. Model calls are hops named `llm_<purpose>`.

### Like and Dislike as scores (built, on with the Langfuse keys)

A Like or Dislike on one of Waldo's messages in the app's main chat becomes a Langfuse score on the trace the message came from: the owner turn that replied, or the scheduled job that wrote a day card.

- **What the score carries.** `name: reply_rating`, a `BOOLEAN` value (Like is 1, Dislike is 0), the deployment's environment, and `metadata.source: app`. It carries no message text, owner name or health value. The owner object still keeps its own `reply_ratings` row.
- **How a score finds its trace.**
  - An owner turn's reply is saved as `<trace key>-reply`, so the reply's id names its turn. That holds for every listener turn, whose key comes from `ownerTurnTrace`: `app-<n>`, Telegram's `tg-<n>` and iMessage's `imessage-<n>`, whose `turn` root the listener logs once the reply is frozen.
  - A day card sent to the app is a `scheduled-<uuid>` row. When it is delivered, `app_row_traces` links that row to its job's trace key (`<schedule id>:<occurrence ms>`) for 30 days, Langfuse's retention. A Brief sent straight to the app links at that send; a record that reaches the app through the outbox links at its receipt (`linkingAppRows`).
  - A delivered row is linked only when its job's key can be scored, so the table holds only `<schedule id>:<time>` and `<surface>-<n>` keys.
  - A key that names one turn or one occurrence maps to its Langfuse trace id through `md5(<owner salt>:<trace key>)`. The exporter uses the same rule.
  - The salt is a random value kept in the owner object, and an account erase wipes it. Without it, every owner's `app-1` would share one trace.
  - A key shared by unrelated work (`telegram-unlinked`) keeps a random trace id, or every such trace would become one. A retried turn or occurrence that reaches a new isolate now joins its earlier trace as a second root, where it used to start a new trace.
- **What a change does.**
  - Each change deletes the score it replaces, then creates a new score under a fresh id. Langfuse overwrites a score only within the day it was made.
  - A clear only deletes.
  - The calls for one owner run one at a time. Each is tried once, and a 207 is not retried.
  - A failure logs `{"hop":"rating_score","ok":false,"code":"http_<status>"}` and nothing else.
  - Score deletes spend from Langfuse's 50-a-day trace-data deletion bucket.
- **What is not scored.** A rating on a row with no linked trace scores nothing (`unlinked`). That includes rows written before this link existed, rows older than 30 days, and a scheduled message that reaches the app chat by a direct send other than the day card's, which is not linked yet.
- **Retention.** Deleting a trace deletes its scores.

### Retention (built, off)

The privacy notice promises that traces are deleted after 30 days, and the Langfuse Hobby plan has no retention setting. `packages/runtime/src/observability/langfuse-retention.ts` enforces it from the daily cron (`17 3 * * *`, staging only; production has no cron trigger until the owner turns this on).

- **Selection.**
  - A trace is aged by its root observation's start: `GET /api/public/v2/observations` with `isRootObservation=true` and `toStartTime` set to now minus 29 days.
  - Before deleting, one guard read per batch (`filter`: `traceId` any of the batch, `startTime >= cutoff`) keeps any trace with activity after the cutoff.
  - Only traces in the project the keys belong to (`GET /api/public/projects`) are touched.
  - Langfuse retired the trace list: `GET /api/public/traces` is served only until 16 Nov 2026 ([migration](https://langfuse.com/faq/all/deprecated-api-migration)). That is why the sweep uses the observation list.
- **Rating scores.** `reply_rating` scores older than the cutoff are deleted on their own (`GET /api/public/v3/scores`, then `DELETE /api/public/scores/{id}`), because a score can outlive a trace that never reached Langfuse.
- **Deletion.** `DELETE /api/public/traces` with 40 ids at a time. Langfuse deletes the observations and scores too, usually within 15 minutes ([Data Deletion](https://langfuse.com/docs/administration/data-deletion)).
- **Limits** ([API limits](https://langfuse.com/faq/all/api-limits), Hobby plan):
  - The general bucket allows 30 requests a minute. Every request is paced 2.1 s apart.
  - Deletion allows 50 requests a day per organization, and the same bucket covers trace and score deletes. A run's trace and score deletes together use at most 40, about 1,600 traces, which leaves 10 a day for people and for rating changes (each change of a Like or Dislike deletes the score it replaces). Scores take at most 5, and only what the traces left.
  - Metrics API v2 allows 100 requests a day. A run makes three.
  - A 429 waits for its `Retry-After` and is retried three times. If it still holds, the run ends `incomplete` and the next day resumes.
- **Modes.** `LANGFUSE_RETENTION_SWEEP` is a `WALDO_SWITCHES` entry: `dry` on staging, `0` (off) in production.
  - `dry` makes every read and deletes nothing.
  - `1` deletes.
  - Any other value is off.
- **Backlog.** Before deleting, the sweep counts root traces through `GET /api/public/v2/metrics`:
  - `backlog`: older than the cutoff;
  - `overdue`: already past the 30 days promised;
  - `daily_new`: arrived in the last day.

  From those it works out `days_to_clear`. The value is `never` when one day's arrivals alone fill a run's 1,600-trace budget. A run with `overdue` above zero logs at error level, because the promise is already broken. The repo has no alerting (see the production runbook, S10), so the Worker log is where this shows.
- **Log.** One line with counts and status codes only, never a trace id:

  `langfuse retention sweep <mode> <state> backlog= overdue= daily_new= days_to_clear= candidates= deleted= would_delete= skipped_recent= skipped_project= scores_deleted= would_delete_scores= requests= last_status=`

  States are `complete`, `incomplete` (budget or rate limit; resumes next run), `partial` (a failure after some deletes) and `failed`.

### Context size per model call

Each `llm_*` generation carries numeric metadata (bytes, UTF-8) describing what filled that call, never text: `context_system_bytes`, `context_request_bytes`, `context_tools_count`, `context_tools_bytes` (the tool definitions sent), `context_tool_turns_bytes`, `context_history_messages`, `context_history_bytes`, `context_current_bytes`, `context_attachments`, and on the owner reply one `context_system_<section>_bytes` per system-prompt section (`reasons`, `behavior`, `health`, `clock`, `memory`, `orders`, `loops`, `skill_catalog`, `task_context`, `skill_procedures`). The sections plus their joins equal `context_system_bytes`. What rides the owner's message as the turn context is sized per section as `context_turn_<section>_bytes`. Calls whose system prompt carries the voice block (`llm_reply`, `llm_background_decision`) also carry `voice_version`. Trace schema version 6.

### Model calls, tokens and cost

Each model call is a Langfuse generation with `model.name`, `usage_details` (`input` uncached, `input_cached_tokens`, `output`) and `cost_details` (`input`, `output`, `total` in USD). Cost is computed in the Worker from `packages/runtime/src/llm/pricing.ts`, the one place prices live, so it does not depend on Langfuse's model price table. A model missing from that table still reports tokens, and Langfuse can price it from its own table. Langfuse sums generation costs into the trace and session totals, which include late memory calls.

Deploy with both vars so traces carry them:
`npx wrangler deploy --name waldo-runtime-staging --var WALDO_OWNER_TELEGRAM_ID:<id> --var WALDO_ENVIRONMENT:staging --var WALDO_RELEASE:$(git rev-parse --short HEAD) --var LANGFUSE_CAPTURE_TEXT:true`

### Durable cost ledger

`waldo.cost_ledger_daily` (Supabase, migration `20261020120000_waldo_cost_ledger.sql`) holds one row per owner, UTC day, cost kind (`turn`, `proactive`, `background`, `worker`, `heartbeat`, `eval`) and model: calls, input, output, cached and cache-write tokens (`cache_write_tokens`, migration `20261030140000`; input includes both), hosted web searches, `sandbox_ms`, `usd_estimate`, and the reserved `browser_ms` and `broker_calls` (no producer yet). Rows that are not a model call file under model `''`. The USD figure comes from `llm/pricing.ts`; an unpriced model counts tokens at `0` USD (every model the router can pick is priced, Workers AI Gemma included; embeddings and transcription write no usage hop, so they are not in the ledger).


`turn` is the owner's chat; `proactive` (migration `20261215100000`) is a run Waldo started, a `loop_` trace, filed under `turn` before it; a hop's own `cost_kind` wins over both (`cost-rollup.ts` `ledgerKindOf`; the `model_served` line names the same kind). `waldo.cache_run_kind_daily` keeps the same rows per UTC day and run kind (`chat`, `loop`, `worker`, `intake`, `other`) across every owner, with `usd_estimate` and the one-hour share of the cache writes (`cache_write_1h_tokens`). The admin spend view shows each owner's chat, Waldo's own and worker dollars, and dollars per run kind. To check a day against the Anthropic Console, sum `usd_estimate` over Claude models for that UTC day: the Console bills Anthropic only, while the ledger also holds OpenAI and Workers AI rows.

The owner's Durable Object is the only writer. `packages/runtime/src/observability/cost-rollup.ts` folds each turn-log hop with usage into per-day deltas held in the DO's KV, and after the hop sends them over the signed router rail (`waldo.cost_ledger_add`). It is write-behind: the turn never waits on Supabase, a failed send keeps the deltas and retries the same batch id on the next hop (the database ignores a batch id it has already applied), and a batch refused 20 times is dropped with a `cost_ledger` hop (`code: sync_failed`). Deleting the owner deletes their ledger rows.

It is off unless the Worker var `WALDO_COST_LEDGER_SYNC=on`. Staging sets it `on` (the migration is applied there); production sets it `off`. Rollback is the var back to `off`.

The same KV keeps the owner's spend for the current UTC month (`cost_month_usd`), counted from every delta recorded while the ledger is on, whether or not it has reached Supabase yet. At `MONTHLY_SPEND_LINE_USD` (50 USD, every owner, `llm/cost-ledger.ts` `spendSmall`) work Waldo starts on its own runs on the deploy's auxiliary model (Haiku on Claude) until the UTC month turns; the crossing logs one `spend_small_model` hop a month (`code: spend_small_model`), and a total that cannot be read logs `spend_unreadable` and also takes the small model. The owner's own messages and asks stay on the main model, and owners on `SPEND_UNLIMITED_OWNERS` always keep it. With the ledger off there is no month total and so no switch. The total counts model USD only (browser and sandbox time are priced at 0), and it starts at 0 in each DO storage, so the first month undercounts.

Known gap: the ledger can still undercount billed tokens, so treat the baseline as a floor. An OpenAI call that ends `oversize` (incomplete output) returns no `spent`, so tokens the provider billed for are not logged.

A failed attempt the provider still billed (a reply with neither text nor a tool call, a response from the wrong model, a reply a post-call hook halted) reaches the turn log as an `llm_<purpose>_attempt` hop (`llm_task_attempt`, kind `worker`, for a task worker call, where it also counts toward the owner's monthly spend) with usage under the model that billed it, whether the turn was answered by a fallback, ended on the template floor, or failed. Tokens a model billed on an earlier try of the step it then answered join that call's usage. A provider that reports more cache reads and writes than the whole prompt logs a `usage_anomaly` hop (`code: cache_exceeds_input`, no numbers) and prices its uncached input at 0.

An active admin sees the same window per owner, with a deployment total, under "Spend (last 30 days)" on the console admin page. It is read through `waldo.admin_cost_summary` (migration `20261024010000`), a signed call that answers only an admin's DO and returns owner, day, USD, calls, input and cached tokens. On a deployment with the ledger off the table says nothing was recorded.

Spend per owner per day for the last 30 days (service role):

```sql
select o.do_name, l.day, sum(l.usd_estimate) as usd, sum(l.input_tokens) as input, sum(l.cached_tokens) as cached
from waldo.cost_ledger_daily l join waldo.owners o on o.id = l.owner_id
where l.day >= current_date - 30 group by 1, 2 order by 2 desc, 3 desc;
```

`scripts/cost-report.mjs` turns the ledger (exported with the query in its header) and Langfuse's model calls into a per-owner, per-day table of calls, traces, input, cached tokens, cache share, output and USD, with a `--baseline` window for before and after. It is the baseline every cost change is judged against.

### Spend per message the owner acted on

`waldo.outcome_metric_daily` (migrations `20261224060000_waldo_outcome_metric.sql` and `20261225050000_waldo_unseen_messages.sql`) is the measure Waldo's own spend is judged by. It has one row per owner and UTC day: total and own spend from the ledger, runs and dollars that ended silent, dollars by what a run was about (health, mail, calendar), and what came after each message a run sent. The owner's Durable Object is the only writer (`observability/outcome-rollup.ts`). It sends the last seven whole days after each run, so a lost send is put right by the next.

- **own_usd** is all spend except the owner's own messages (`kind = 'turn'`).
- **answered**: the owner wrote, reacted, edited, undid or decided a card within 12 hours. **opened**: they only opened the app, seen when the app reads Main chat's newest page, which it does only while it is in front. **nothing**: neither shows. **waiting**: the newest message, still under 12 hours old. An act that names no message counts for the newest one before it.
- **unseen** counts messages inside `nothing` that the owner could not have seen: only the app holds the message, no push for it was accepted, no chat delivered it or its copy, and the app stayed closed for 12 hours. `nothing - unseen` is the count to read as unanswered. Recording starts with the release that added it (`output/message-sight.ts`); a message sent before that is never counted as unseen. A WhatsApp knock saying something waits does not make a message seen.
- Reading a message in WhatsApp or iMessage does not show, so `nothing - unseen` is still an upper bound on ignored.
- A run about two things counts in both topic columns.

```sql
select o.do_name, sum(m.own_usd) as own_usd, sum(m.own_usd) / nullif(sum(m.answered + m.opened), 0) as usd_per_acted_on,
  sum(m.silent_usd) / nullif(sum(m.own_usd), 0) as silent_share, sum(m.total_usd) / count(distinct m.day) as usd_per_day,
  sum(m.nothing - m.unseen) as unanswered, sum(m.unseen) as unseen,
  sum(m.health_usd) as health_usd, sum(m.mail_usd) as mail_usd, sum(m.calendar_usd) as calendar_usd
from waldo.outcome_metric_daily m join waldo.owners o on o.id = m.owner_id
where m.day >= date_trunc('month', now()) group by o.do_name order by own_usd desc;
```
