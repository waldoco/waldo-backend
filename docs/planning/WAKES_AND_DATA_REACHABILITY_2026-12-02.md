# Wakes and data reachability, 2 December 2026

Lane S6. Read at integration `fb36977fa` (`claude/rebuild-integration`). Paths are under `packages/runtime/src` unless they start with `packages/`. Line numbers drift; search for the named constant.

The rulings this is checked against: facts and timers are judged by the model; the three day cards are baselines Waldo may move; code keeps only backstops and the closed fence list (CLAUDE.md); a setting changes when and where Waldo speaks, never whether it wakes or thinks; a failed loop run retries with growing waits instead of a 24-hour quarantine, and loop runs sort first (`REBUILD_RULINGS_2026-11-29.md`, 30 Nov ruling 10).

Evidence: source read at that SHA, plus `packages/runtime/test/loop-run-failure-policy.test.ts`. That test reproduces A1 and A2 below in a real owner object's storage, with the real `Scheduler`, `loopJobs` and `runLoopTimer`. All four cases fail at `fb36977fa`. Items marked `[inference]` were not run. Where a "withheld" cell is already in the [restriction audit](RESTRICTION_AUDIT_2026-12-02.md), it cites that item (`S4 #n`) rather than repeating it.

## Ranked gaps

| # | Gap | Effect on Waldo | Fix | Owner |
|---|---|---|---|---|
| 1 | **A loop run that throws 3 times is paused for 24 hours.** `scheduler/multiplexer.ts` `applyFailurePolicy`: retries come at 30 s and 60 s, then `QUARANTINE_MS`. `loop_run` is quarantinable and sorts 14th of 16 kinds (`scheduleKindPriority`), behind the nightly pass, standing orders and infrastructure kinds, with `MAX_DUE_PER_ALARM = 8`. | A model outage of about 90 seconds pauses that run, whether it is a Brief, a follow-up the model set, or a facts run, for a day. Worse, `loopJobs.factsArrived` finds the paused `facts:` note still `armed`. Its `due_at` is in the past, so it does not re-place it, and **every new fact for 24 hours joins a run that will not fire**. A facts note whose schedule row is gone is never placed again either. All of this is proven red by the test. | Loop runs never quarantine. They retry with growing waits, capped, with one log line per retry giving its reason. `factsArrived` re-places a waiting run whose row is paused or missing. Loop runs sort right after reminders (reminders keep their exact minute). | S6, phase 2 |
| 2 | **Turning the Brief off skips the run.** `tasks/one-loop.ts` `runLoopTimer` (`briefOff`) skips the `baseline:brief:` row, so Waldo does not wake at all. | A setting stops Waldo thinking, which breaks "settings never make Waldo dumb". | The run goes ahead. Its message is held with the reason "the owner turned the daily Brief off", like `held_consent`, and the run is told the setting. | S6, phase 2 |
| 3 | **Open loops are withheld from every run.** `channels/loops.ts` `openLoopsPrompt` drops loops tainted by outside content. The owner-do call site passes `mail = false`, so mail follow-ups are hidden. Overflow points to "the owner's ledger", which is not a tool. The run inventory sends the model to this section for open loops. | Waldo cannot see its own follow-ups from mail or outside content until one comes due, and it cannot read the overflow. | List them all, quoting outside titles as data (mail follow-ups already are), and point overflow at a read. Call site: `owner-do.ts` near `openLoopsPrompt(loops, …, false, …)`. | S6 (`loops.ts`); owner-do line: hot-file writer |
| 4 | **The inventory doesn't name most data kinds** (B below). It lists mail, calendar, health (`get_health` only), memory, open loops, reminders, contacts, Drive, look-up findings, imports, MCP, place and weather, and screen time. It never names: long health history (`query_health`, `get_health_baselines`), health logs, medications, standing orders, past chats (`search_history`, `search_episodes`), the fact history (`whats_new_since`), a person across sources (`person_view`), a phone day (`device_day`), mail attachments, workspace files and artifacts, background tasks (`check_task`), memory files, notes, skills, quests, or approvals. | The model fetches only what it knows exists. A first run does not know it can read a year of health or past conversations. | Add `runSources` lines in `tasks/run-inventory.ts`. They already show only while their tool is offered and eligible. Health lines need the consent check that owner-do passes in. | S6, phase 2 |
| 5 | **Fact producers that are missing.** `inbox/weather.ts` `weatherFact` has no caller, so no weather fact is ever written. Phone focus changes reach `deviceFocus` (owner-do), which writes KV for the night line but no `focus_on`/`focus_off` fact. A WHOOP sync writes no `health_landed`; only a changed derived row reaches the loop as `health_changed`. | Weather and focus changes never wake a run. New wearable readings that move no score are silent until the next run reads health. | Wire `weatherFact` on a location arrival and the first pass of the day. Write a device fact from `deviceFocus`. Write `health_landed` from the provider sync. `[inference]` The app may post `focus_on` and `screen_time_landed` through app ingress (`ingress/convert.ts` `APP_KINDS` admits `device`). Check waldo-app before building the focus fact. | S6 ingress; owner-do lines: hot-file writer |
| 6 | **No read tool for pending approvals.** Approval state changes arrive as `approval` facts. `get_context` returns only the time. No tool lists cards still waiting. | After the fact page, the model cannot see what still waits on the owner. | A read tool, or an inventory line naming an existing one. | S4 (`permissions.ts`); orchestrator to assign |
| 7 | The spend hard stop completes a due follow-up and its note is lost (`runJob`, `held_spend`). The facts stay unread past the cursor, so they are kept. | A timer the model set before the stop never comes back after the month turns. | Leave a `timer` fact carrying the note (the kind exists and has no writer). | S6 |
| 8 | `whats_new_since` filters only on the original fact kinds (`packages/contracts/src/tools/schemas/deep-reads.ts:9`). It lacks `health_changed`, `mail_state`, `reaction`, `task`, `approval`, `approved_call`, `finding` and `announcement`. Unfiltered reads return them. | Low: the model can read them unfiltered. | Add the kinds (additive). | S4 / orchestrator |
| 9 | The alarm pass returns before any loop run when the owner has no bound surface or the directory cannot answer (`owner-do.ts` `alarmWork`, the `rearmSharedAlarm(... NO_SCHEDULE_WAKE ...)` branch). | Waldo does not think or learn while no surface takes its words. This is low impact: it applies only to an owner with no surface, or during a directory outage. | Run loop runs and hold the message. | hot-file writer |

Checked and **not** gaps, so nobody re-flags them:
- `health/wakes.ts` reasons are labels, not gates. `health/recompute.ts` tags every changed day (`onDayChanged → tag(day, [])`), so a changed row is a fact even with no reason; `markOnce` only stops a reason label repeating that day.
- An unconfirmed zone holds only baseline seeding (`owner-do.ts` near `loop.seed()`). `gateScheduleExecutors` holds only legacy `brief` card rows (`scheduleKindOf`), so facts runs and model timers still fire.
- Quiet hours and the follow-ups setting hold only the message (`held_consent`; `deliverAt` for quiet hours). The run goes ahead.

## A. Wakes: every path that starts a loop run

Kinds of decision: **M** the model chooses, **B** a baseline the model may move, **C** code chooses.

| Path | What wakes it | Who picks the time, and why | What can drop or delay it | Fence on the list? | Dropped wake kept as a fact? |
|---|---|---|---|---|---|
| Facts run (`loopJobs.factsArrived`, from `inboxStore` `arrived` via `OwnerDO.loopInbox`) | Any new inbox fact (dedupe refused at the table) | C: a merge window (`FACTS_MERGE_MS` = 2 min); a writer may pull it sooner, nothing pushes it back | The merge window is ruled ("a burst makes one wake"). **The facts run joins a paused row (gap 1).** | Merge window yes; the pause no | Facts stay past the cursor; delayed, not lost. Before the fix, delayed up to 24 h |
| Baseline Brief, Check-in, Close (`seedBaseline`, `DEFAULT_BASELINE` 07:30 / 13:00 / 21:00, or the owner's pins via `pinnedBaseline`) | The alarm pass seeds today and tomorrow | B: defaults or the owner's pin. The model moves or skips any day's row (`timers` on `end_run`; tomorrow's row is listed in Timers) | Not seeded while an app owner's zone is unconfirmed. A slot more than `SEED_GRACE_MS` (1 h) past is not armed. **Brief off skips the run (gap 2).** | Zone: the baseline is wall-clock, so the hold follows the owner's settings; Brief off: no | A skipped Brief leaves nothing; the next run reads every fact |
| Model timers (`applyTimers` add/move/skip; `follow_up` with `until`; `defer`) | `end_run` | M | `MIN_TIMER_MS` 5 min floor (loop breaker, ruled). Spend stop drops a due one (gap 7). Pause on failure (gap 1) | Breaker and spend: yes | The note is lost at the spend stop |
| Open-loop due (`syncLoopDueWakes`, `loop_due:<id>@<due>`) | A loop's due time. A date-only due wakes at the day's Brief time | M (the model or owner set the due) | Skipped when the loop is closed or re-dated. A due more than 1 h past at seeding is not armed | n/a | Closed loop: nothing owed |
| Approval resume (`loop-checkpoint`, `approval` fact) | The owner decides a card | Owner | Joins the facts run | n/a | Fact kept |
| Owner answers `ask_owner` (`answerWaiter` → `loopFactsArrived`) | The owner's answer | Owner | Facts window | n/a | Told-today holds the answer |
| Task finished (`task` fact, `owner-do.ts` near `inboxDedupeKey.task`) | A worker settles | Worker | Facts window | n/a | Fact kept |
| Health (`health_changed` from recompute; `health_landed` from the app; `owner_woke` with `WAKE_BRIEF`; `workout_ended` label with `WORKOUT_WAKE`) | Readings land | C detects that a row changed; the model judges it | Written only under health model-use consent (fence). `owner_woke` only if the night ended within `WAKE_BRIEF_FRESH_MIN` (180); `workout_ended` within 180 min | Consent yes; the freshness windows are labels on a fact that still arrives | `health_changed` is always written for a changed day; WHOOP writes no `health_landed` (gap 5) |
| Calendar, mail, mail state, contacts, location, device power, app open, sleep plan, zone change, reactions, announcements, findings, onboarding | Ingress (Queues consumer `appendIngress`, app routes, backfill Workflow) | C writes the fact; M judges it | Spam and Trash are not mail facts (ruled). Announcements need the owner's feature-news setting | Yes | Kept |
| Weather, focus, screen time | No writer at the backend (gap 5) | — | — | — | Never written |
| Sign-up / onboarding (`onboardingRun` → `onboardingArrived`, onboarding facts) | The core set answered, each later batch | C (first constellation is the first run) | Facts window | n/a | Kept |
| Memory upkeep (`life_review` rows, `armMemoryReview`) | Night and week | C baseline | Not a brain run: starts a worker job | n/a | Re-armed each pass |
| Retired kinds (`heartbeat`, `patrol`, `brief`, `pre_activity_spot`) | Old rows | — | Drained (`retiredScheduleKind`) | n/a | Replaced by the loop |
| Lease held (owner turn or another run), owner's message fences a wake | — | — | `postpone` 60 s; the cursor moves only on a completed run | Yes (one run at a time) | Facts re-read |
| Loop breaker (`BREAKER_RUNS_PER_HOUR` 60) | — | — | Run postponed 60 s while tripped | Yes | Kept |
| Alarm pass with no surface or directory retry | — | — | Returns before any loop run (gap 9) | No | Facts kept, delayed |
| Pass budget (`machineRoom`, `MAX_DUE_PER_ALARM` 8) | — | — | Left due for the next pass; loop runs sort 14th (gap 1) | Platform | Kept, delayed |

## B. Data reachability

"Fact" means the kind arrives as an inbox fact that wakes a run. "Tool" means the model can read it on every run (one catalogue; `eligibility.ts` still hides tools for unconnected features, S4 #3). "Inventory" means a line in the run's "What exists" names it with its tool (`owner-do.ts` `inventory`, `tasks/run-inventory.ts` `runSources`).

| Data | Stored | Fact | Tool | Inventory | Withheld, cut or summarised |
|---|---|---|---|---|---|
| Mail (every account) | Gmail; facts in `inbox_facts` (FTS) | yes (`mail`, every label but Spam and Trash) | `search_communication`, `get_communication`, `read_thread` | yes | Credential drop replaces a whole body (S4 #4); 5-account read cap (S4 #13); 2,048-run omission (S4 #14); `first_lines` 500 (S4 #17) |
| Mail state (read, archived, starred) | facts | yes | `read_thread`, `whats_new_since` | via mail | no kind filter (gap 8) |
| Mail attachments | Gmail | no | `read_mail_attachment` | **no** (gap 4) | — |
| Calendar (Google) | Google; facts | yes | `query_calendar`, `query_availability` | yes | 5-account cap (S4 #13); 250 rows and 20 windows (S4 #17) |
| Calendar (phone) | DO `device_calendar` | yes (`account: phone`) | `query_phone_calendar` | yes (`DEVICE_CALENDAR`) | — |
| Contacts (phone and Google) | DO phone contacts; Google | yes (`contact`) | `search_contacts`, `person_view` | yes (phone line; Google when connected) | 10 emails / 10 phones (S4 #18) |
| Health readings, scores, Form | Supabase health plane | yes (`health_landed` app, `health_changed`) | `get_health`, `query_health`, `get_health_baselines`, `show_health_chart` | `get_health` only (gap 4) | Consent fence; 31-day `get_health` cap (S4 #22); composer health view dropped whole on oversize (S4 #7); workers have no health read (S4 #5, needs a ruling) |
| Health logs, medications, sleep need | Health plane, DO | no | `list_health_logs`, `list_medications` | **no** (gap 4) | — |
| Phone and device (power, app open, sleep plan, zone) | DO `device_signals`, facts | yes | `device_day`, `get_device_context` | place line only | — |
| Focus mode | DO KV (night line) | **no** (gap 5) | standing "night" fact | standing fact | — |
| Location | Health plane `phone_context` (coordinates), facts (place names) | yes (`location`) | `get_device_context`, `device_day` | yes | Coordinates by tool under consent (fence) |
| Weather | WeatherKit | **no writer** (gap 5) | `get_weather` | yes | — |
| Screen time | Health plane | **no writer** at the backend `[inference]` the app may post it | `get_screen_time` | yes | — |
| Files, workspace, artifacts | R2, DO | no | `workspace_*`, `list_artifacts`, `read_artifact` | **no** (gap 4) | — |
| Drive and Docs | Google | no | `read_drive`, `read_document` | yes | — |
| MCP connectors | DO grants | `approved_call` only | `search_mcp_tools`, `read_mcp_tool`, `call_mcp_tool` | yes | 500 tools, 32 KB definitions, 4 KB instructions (S4 #12) |
| Memory files | DO `memory_files` | no | `memory_files` | core files are loaded whole into the run; no line | — |
| Waldo's notes | DO | no | `read_notes` | standing | 2,000 chars with `MEMORY_FILES` off (S4 #9) |
| Life model: spots, constellation, profile, people | DO claims and constellation tables | no | `read_memory`, `person_view`, `join_life_model` | yes (`read_memory`) | Summary cut at 40 spots and 12 patterns, names a wrong tool (S4 #6); join reads 400 spots (S4 #15) |
| Told-today | DO `told_today` | owner replies and reactions only | standing every run | standing | 8 days, 8,000 chars an entry (S4 #23) |
| Open loops and follow-ups | DO loop book | due time wakes | standing section | yes, pointing to the section | **Outside and mail loops hidden, overflow unreadable (gap 3)** |
| Reminders and standing orders | DO | fires | `list_reminders`, `list_standing_orders` | reminders yes; orders **no** | now-frame 15 reminders (S4 #20) |
| Quests and goals | DO quests | no | standing "Goals" | standing | 12 open quests (S4 #27, in flight) |
| Approvals | DO approvals | yes (`approval`) | **no list tool** (gap 6) | no | — |
| Task results | DO jobs | yes (`task`) | `check_task` | standing running and finished lines | worker caps (S4 #26, #30) |
| History and search | DO chats, episodes, inbox FTS | — | `search_history`, `search_episodes`, `whats_new_since` | **no** (gap 4) | — |
| Look-up findings, imports | DO | yes (`finding`) | `list_owner_findings`, `read_import` | yes | — |
| Skills | DO | no | `skills_list`, `skills_load` | no | `HEALTH_ACTIONS` (S4 #27) |

## Hand-offs

- To the hot-file writer for `channels/owner-do.ts`: the open-loops `mail` flag (gap 3); wiring weather and focus facts (gap 5); loop runs without a surface (gap 9). S6 sends exact lines.
- S4 / orchestrator: an approvals read (gap 6); `whats_new_since` kinds (gap 8).
- S6 phase 2, in order: gap 1, gap 2, gap 4, gap 7, then gap 3 (`loops.ts`) and gap 5 once the owner-do writer answers.
