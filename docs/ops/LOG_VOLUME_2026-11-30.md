# Worker log volume, 30 November 2026 (HEY-291)

Cloudflare log billing starts on 1 December. This note counts what the hot paths write, estimates the lines per owner per day, and proposes cuts. It does not change the observability settings in wrangler; those are the owner's call.

I read the source on `claude/rebuild-output-bef594` at `0729cf873`. That branch includes lane A at `b91b79e60`. It is not yet merged into `claude/rebuild-integration`, which is at `16c7ac4ee`.

The line counts below are estimates from how often each call runs. No staging logs were read. The pricing figure at the end is from memory, not checked against Cloudflare's current price page.

## The biggest source: the turn log

Every `TurnLogEntry` goes to one `log` sink in `OwnerDO` (`channels/owner-do.ts`, the `const log = (entry: TurnLogEntry)` closure). That sink writes the same entry to three places:
- the trace table in the owner's storage;
- `console.log` (with `text` dropped);
- the OTLP exporter.

So every hop in a turn is also a Worker log line.

### Lines per owner turn or loop run

| Hop | Emitted by | Lines per run |
|---|---|---|
| `composer_phase` | `owner-turn.ts`, once per context-building phase | about 4–6 |
| `llm_<purpose>` and `llm_<purpose>_attempt` | `owner-turn.ts` lines 552–566, once per model round plus once per billed attempt | about 2 per round; a run has about 2–4 rounds |
| `tool_<name>` | `owner-turn.ts` line 1055, once per tool call | about 3–8 |
| Others | `complete_phase`, `run_end`, `memory_flush`, `context_window`, `light_route`, ... | about 3–5 |

That is about **20–30 lines per turn or loop run**.

## Lines per owner per day

| Source | How often | Lines per day |
|---|---|---|
| Owner chat turns | about 15 a day × about 25 lines | about 375 |
| One-loop runs (baseline Brief, Check-in and Close; fact windows; follow-ups) | about 12 a day × about 20 lines | about 240 |
| Alarm passes (heartbeat every 30 min, `alarm nothing_due`) | about 48 passes | about 50–100 |
| Health sync (`health_series` and `health_scores` in `health/producer.ts`; `app_health` ingest) | phone background sync, about every 15–60 min | about 50–250 |
| WhatsApp ingress (`whatsapp_turn_start` per message; failures only otherwise) | per owner message | about 15–30 |
| Task workers (`llm_task`, `llm_task_attempt`, `task_worker_alarm`) | per task attempt | about 10–50 |
| Silent push (`app_sync_push`) | up to 48 a day | **0–48, cut to failures only (below)** |
| Connectors, Google reads (`google_read_accounts`, `calendar_read` on success) | per read | about 10–40 |

The total is about **800–1,100 lines per owner per day**. That is about 25,000–35,000 per owner per month.

Pricing, from memory and to be checked: Workers Logs on the paid plan includes about 20 M lines a month, then charges per extra million. At these rates the included lines cover a few hundred active owners, so volume is not a cost problem at beta size. The real risks are noise and the per-invocation line cap, which matters most on the long alarm pass.

## Proposed cuts

Errors, audit lines and anything a run's outcome depends on are kept. No line may ever carry a health value. Today none does: `health_series` logs a code, never a reading. Keep it that way.

| # | Cut | Where | Owner | Saves per owner per day |
|---|---|---|---|---|
| 1 | Write a successful turn hop to the trace table and OTLP only, not to `console.log`. Keep `ok: false` hops and one `run_end` summary line per run in the console. | the `log` closure in `owner-do.ts` | integration / loop (B) | about 500 |
| 2 | One line per run instead of per step: fold `composer_phase` timings into the `run_end` line. | `owner-turn.ts` | B | about 100 |
| 3 | Drop `alarm nothing_due`. A pass that does nothing needs no line, and the heartbeat row records it. | `owner-do.ts` line about 3868 | integration | about 48 |
| 4 | `health_series` and `health_scores` on success: sample 1 in 10, or drop them. Keep `vitals_unread`, `passive_unread` and `weight_demand` failures. | `health/producer.ts` | A | about 50–200 |
| 5 | Successful Google reads (`google_read_accounts` when ok, `calendar_read` when ok): drop. | `tools/live/google.ts` | connectors | about 10–40 |
| 6 | `whatsapp_text_first` with ok true, and `whatsapp_turn_start`: keep one of the two. | `whatsapp-webhook.ts`, `owner-do.ts` | ingress (A) | about 15 |
| 7 | Silent push: log only partial sends and failures, not clean sends or "no devices". **Applied here.** | `output/live-sync.ts` | C | up to 48 |

Cut 1 alone takes the estimate to about 300 lines per owner per day, and the trace table keeps every hop.

## Not cut

- Every `console.error`: 117 call sites, all failure paths.
- Spend and cost-ledger failures.
- `otlp_export` failures.
- Forget-pass lines, which are audit.
- WhatsApp failure codes.
- The staging-only `WHATSAPP_DEBUG_LOG` payload logging. It is off outside staging by code, and the owner rulings send it before production.

## Applied in this commit

`output/live-sync.ts`: a clean silent push and an owner with no devices no longer log. Partial sends, refusals, send failures, unreadable receipts, retired tokens, the daily cap and missing configuration still log. `delivery-gate/**` writes no logs.

## HEY-291 decision (30 November, evening)

The ledger line (CO-04) says "cut two housekeeping lines, about a third of 42,500 events a week" but names neither line, and stored staging logs cannot be read from here. Design's rule:
- Cut, or fold into the trace, any line that fires when nothing happened.
- Keep every line that records a decision, an outcome, an effect or a failure.

Applying the rule across the runtime source at `17768ac2d`:

| Line | Fires | Per owner per week | Decision |
|---|---|---|---|
| `alarm` `nothing_due` (`channels/owner-do.ts` ~3801; logs only with `ONE_LOOP` off, as staging runs today) | every idle alarm pass, about every 30 minutes | about 336 | **Cut.** The alarm heartbeat key and the Cron sweeper's central beat already record that the pass ran. The cut goes to B (hot file). |
| `app_sync_push` on a clean send or no devices | each silent push | up to about 72 at the new 20-minute interval | Already cut to failures and partial sends in `1e1cdff3f`. |
| `whoop` `idle` | none: an idle WHOOP pass returns before `finish` logs | 0 | Nothing to cut. |
| `alarm_sweep`, `agent_mail_rule_sweep`, retention and Photon lines | once a day per Worker, not per owner | about 7 each, Worker-wide | Kept: each records an outcome. |
| `health_series`, `health_scores` | when a read is truncated, or work is done | small | Kept: these record work. |
| `composer_phase` | per run | per run | Kept: not housekeeping (folding it into `run_end` stays proposal 2 above). |

[inference] The two lines in the ledger were most likely `alarm nothing_due` and the clean `app_sync_push`. At 48 and 48 a day, that is about 670 per owner per week. Over the roughly 20 owners on staging that week, it is about 13,000, close to a third of 42,500. Both are now cut, one here and one by B.
