# Rebuild rulings, 29 November 2026

Progress is tracked in the Linear document 'Rebuild checklist: one loop (live)' (P-HEY-4).

Owner rulings from the side session on the rebuild design ("Waldo rebuild: one loop, and the data under it", Claude Doc Mauybevz5aWiturTnzCSye). This file is the hand-off for the build. Planning text does not authorise deploys, migrations or switch changes: each still needs the owner's go.

## Principle

Code establishes facts and keeps hard fences. The model decides what to read, when to speak, act, defer or stay silent. Nothing in code filters what the model may see, except consent and egress fences.

## Decisions

| # | Decision | Ruling |
|---|---|---|
| 1 | Runs | One brain run per owner in `OwnerDO` (only writer). Long or background work runs in task workers (`TaskWorkerDO`) that propose; the brain applies once. Owner messages interrupt a wake; mail and health facts queue. Today only owner chat uses workers (`start_task`); wakes, Brief, triage, prep and check-backs run inside `OwnerDO` and must move. |
| 2 | Reaching out | Facts and timers the model judges. Brief, Check-in, Close become a baseline schedule the model can move, skip or add to. Night, sleep window and focus are facts. Only fences in code: auth and signatures, consent, egress after outside content, cards for credentials/payments/deletion, medication dosing, schema, cost ceiling and a loop breaker, merge window, provider rules, owner's own settings. No daily cap. |
| 3 | What a run sees | Fixed cached base; standing files (goals, Waldo's notes and life-model summary, told-today record, time and zone); every new event since last run, unfiltered, paged when long; an inventory of what exists and the tool that reads it. The model fetches the rest. Delete recall-score selection, the 3-day health-tool window, the mail label filter and per-path "what changed" text. |
| 4 | Tools | One catalogue for every run; authority checked per call. Stops mid-run tool promotion (cache-breaking). Needs a security review. |
| 5 | Told-today | One table of what Waldo said or did on any surface, in words; written by the outbox on delivery and by ingress on owner replies/reactions; read every run. Retires per-class counters and cooldowns. |
| 6 | Health | ADR-0081 code-computed scores kept. A health fact (no numbers) when data lands. Long history and baselines; retention beyond 90 days allowed with consent (update `docs/app/HEALTH_PLANE_AMENDMENT.md` first). Form is the central score (see Form below). |
| 7 | Mail | Every mail on every account is a fact (sender, subject, label, account, thread, first lines). Gmail push (Pub/Sub watch on INBOX) stays, plus a slow safety sweep. Drop only Spam and Trash as new-mail facts; Drafts and Sent are readable by tool. Refinements: per-mail ledger keyed on Gmail historyId; owner-taught plain-English triage guidance and learned sender notes in the life model; outcomes act / interrupt / hold for the Brief; facts are pointers, bodies by tool; mail from senders not in the People map is read in a task worker. |
| 8 | App sync | Live WebSocket when the app is open; silent push when closed; version handshake (the app pins health 5 / chat 7 while the backend serves 15 / 11); every fact carries its age; iOS background sync. Add phone contacts and location sharing with consent. As real-time as possible. |
| 9 | Delivery | New integration branch; three parallel build sessions (data and ingress, loop and reasoning, output and app sync) on disjoint files, orchestrated by one session. Fast gate before any staging deploy: typecheck, guards, one smoke owner turn at the exact SHA. Full wall and evals are not blocking. Superseded by "Cleanup now" below: old code is deleted as it is replaced; rollback is the tag or main. |
| 10 | Linear | Restructure into phases (data, loop, reasoning, output, cutover, retire) after the rulings settle. Free plan blocks new issues: reuse parents with checklists. |
| 11 | Life model | One model per owner, written only by the brain from worker proposals. Kinds: profile, people, projects and open loops, spots, constellation, health. Each entry: claim, evidence pointers, confidence, last checked, status, set by Waldo or owner. Waldo revises and retires its own entries; owner corrections win; every revision keeps history. Health kind departments: sleep; recovery and autonomic; load and training; circadian and light; mind and cognition; nutrition and body; conditions and goals. Synced readings stay in the health plane and are read live. Backfill: mail and calendar 15 days; health as far back as exists. Older mail searched on demand. |
| 12 | Background infra | Workflows for long fixed pipelines (backfills, weekly spot review); `TaskWorkerDO` for model work. One job table per `OwnerDO` with a self-re-arming alarm, every job safe to run twice. Dead-letter queues with alerts. Gmail and Calendar watch renewal fixed and logged (log Google's error body; a failed renewal must not overwrite the live channel). One trace ID ingress to brain to delivery. Deletion across every store. Cron only as a fallback sweeper. Email Workers for inbound email. |
| 13 | Ingress | Every webhook verified, queued (Cloudflare Queues, dedupe key from the provider), then written as an inbox fact. |
| 14 | Search | SQLite FTS in `OwnerDO` now; Vectorize later if evals show misses. |
| 15 | Providers | Direct OpenAI and Anthropic APIs for now; AI Gateway later. Code sandbox later. |
| 16 | Skills | Loadable how-tos (health guidance, owner-specific procedures); model proposes edits; owner sees and edits them. |
| 17 | Learning from reactions | Ignores, undos, edits, "stop telling me", and WhatsApp / iMessage emoji reactions are feedback on a specific message; the weekly review turns them into preferences and skills. |
| 18 | Activity log | One app screen of everything Waldo did and chose not to do, with the reason and undo. |
| 19 | Defer | An outcome besides act, speak and silent: "tell them at 18:00". |
| 20 | Cards | Approve, edit or reply; Waldo can ask a question and the same run resumes. Edits become feedback. |
| 21 | Mail-triggered actions | Mail from People-map senders as today. After reading stranger mail, an action that adds or contacts a third party needs a card. Inward, undoable actions on the owner's own things stay card-free. |
| 22 | Consent screens | One onboarding step per source (contacts, location, screen time, long health history): use, retention, on/off, delete. |
| 23 | App screens | Form view, activity log, "What Waldo knows", skills, editable cards; backend serves one contract; app lane builds screens. |
| 24 | Cost | Backfill on the cheap model; runs on the main model; per-owner cost tracked against the $15 target and $50 ceiling. |

## Form

Form is the one tier-1 number every user sees daily (home screen and widget), with its curve to bedtime and the peak and trough windows. Recovery and Weight are the tier-2 pillars beneath it; tier-3 signals feed them.

The evidence base is `docs/research/FORM_TIERED_METRIC_RESEARCH_2026-11-28.md` on branch `claude/form-tiered-metric-research`. It finds today's `form.v10` weights uncited, no two-process term in code, and daylight and movement scored in the wrong direction. It recommends design C: Form from Recovery plus the daytime state (time-of-day structure from a two-process prior anchored on the owner's wake and sleep debt, realised load, daytime strain, daylight in a good direction, the feel tap), equal starting weights learned per person from feel taps; planned demand (Weight by the hour) drawn beside Form, entering only as it happens. RULED (29 Nov): design C. Planned demand (Weight by the hour) is drawn beside Form; demand enters Form only as it happens. Moves toward A only if feel taps show planned demand predicts how the owner feels beyond realised load and daytime strain.

Form drives planning at three scales: today (peak window), this week (move or delegate work to a better day), this month (protect recovery weeks).

Context the model reasons across, beyond Form's own inputs: screen time and late-night phone use (light and sleep onset), focus, sleep stages, SpO2, location and travel, weather, contacts, calendar, mail, goals. These are context, not Form weights; the model connects them.

## Not settled

- The remaining Form rulings in the research doc 6.2: Weight / body-mass naming, the feel tap, wording, ADR-0081 amendment scope, energy windows, two windows, disagreement policy, CRS contract retirement.
- Verification pass on the Form literature citations before an ADR-0081 amendment.
- Which existing pieces (outbox, intent-before-I/O, scheduler quarantine) are complete; the build checks before rebuilding.

## Nuances settled in discussion (binding detail for the rulings above)

Each line names the owning workstream: A data and ingress, B loop and reasoning, C output and app sync.

Reaching out and the loop
- B: Silence is a valid outcome and carries a written reason, logged to the activity log (C).
- B: Reminders keep their exact minute; the model only words them.
- B: Loop breaker about 60 runs an hour per owner, set so it only catches loops, and it pages us when it fires. The $50 monthly ceiling stays.
- B: Merge window: a burst (for example 20 mails) makes one wake.
- B: Night is context: time, the owner's learned sleep window, phone focus mode. The owner's own quiet hours and opt-outs are enforced exactly.
- B: A message from the owner during a chat turn joins that turn instead of starting a second reply; during a wake it fences the wake. Mail and health facts queue.
- B: "Too chatty" eval is wanted but not blocking (fast-gate ruling); add it after cutover.

What a run sees and the cache
- B: Health appears in the inventory only with model-use consent; without it the map shows health as off and no tool returns it.
- B: The only code left between data and the model: consent, egress fences, mechanical paging. Paging never drops; long lists show a page plus counts by sender with pointers.
- B: Move the single system cache marker to just before the per-owner text (two owners share 98.6% of the prefix). The told-today record and "now" ride after the cache breakpoint. Track cache hit rate per run kind.
- B: Errors stay in the run transcript with retry hints; one retry owner.

Mail
- A: Every mail on every account is a fact; drop only Gmail Spam and Trash; Drafts and Sent are readable by tool ("did I reply?").
- B: Owner-taught triage guidance in plain English (ignore / notify / act) plus sender notes Waldo learns from corrections, stored in the life model and read by the model. Not code rules.
- B: Mail from senders not in the People map is read in a task worker that returns a structured summary to the brain. After stranger-mail content, an action that adds or contacts a third party needs a card; inward undoable actions on the owner's own things stay card-free.
- B: Outcomes for mail: act or draft, interrupt, hold for the Brief (a defer), stay silent.
- A: Older mail beyond the 15-day backfill is searched on demand.

Life model
- B: Every entry: claim in words, evidence pointers (never synced raw readings), confidence, last checked, status (active, revised, retired), set by Waldo or owner. Owner-set entries cannot be overwritten by Waldo. Every revision keeps history and is undoable from "What Waldo knows" (C contract).
- B: Profile is one living page, owner-editable. People: top about 50 kept rich, others found on demand; seeded from phone and Google contacts (A), filled from mail and calendar.
- B: Each health department keeps the owner's baseline in words and its active spots. Huberman-grade guidance enters as skills (procedural knowledge), not as facts about the owner.
- B: Workers receive a compact brief including relevant life-model claims; the brain rejects proposals that conflict with stronger evidence.
- B: Weekly review worker re-checks spots: strengthen, revise or retire.
- A/B: Numbers the owner states about their own health may be kept as dated statements (22 Oct ruling); synced readings never.

Form
- B: Form is one tier-1 number with one curve to bedtime and peak/trough windows (home screen and widget); Recovery and Weight are tier 2; Weight (planned demand by the hour) drawn beside Form, entering only as it happens (design C).
- B: Confidence word (high, medium, low) with reasons on every Form result; missing or revoked data widens uncertainty and is never filled with population values shown as the owner's.
- B: Without a wearable: sleep estimated from phone wake and last use; the feel tap carries Form, labelled "from what you told me".
- B: Weekly and monthly view: daily level projected from planned sleep and calendar, uncertainty widening further out. Waldo plans today, this week and this month from it (move or delegate work, protect recovery weeks, protect goal slots).
- B: Context the model reasons across, not Form weights: late-night screen time (light and sleep onset), focus, sleep stages, SpO2, location and travel, weather, meeting density (heuristic), goals.
- B: Before the ADR-0081 amendment, verify the Form literature citations and read the current CRS/form code to keep what holds.

Output and app
- C: A thumbs-up or "loved" tapback on a suggested time can count as yes; a thumbs-down on a nudge is feedback to adjust.
- C: The activity log shows what Waldo did and what it chose not to do, each with its reason and undo.
- C: Consent screen states use, retention length and how to delete, per source.

Infrastructure
- A: Deletion across every store: DO SQLite, R2, Supabase, dead-letter queues, Workflow state; Vectorize if added.
- A: Batch queue messages per owner before calling the Durable Object (backpressure).
- A: Email Workers for inbound email; Cron only as a fallback sweeper that restarts owners whose alarm died.
- B: Copy the Agents SDK scheduler design (job table, callbacks by name, idempotent recurring jobs, skip a run while the previous is still going); do not adopt the SDK.
- A: Workflows never write memory; they end by sending results to the brain as proposals.
- A/C: Backfill and bulk reads on the cheap model (Haiku); per-owner cost tracked against $15 target and $50 ceiling.

Flags found in source to resolve in the build (owner's go needed for any staging change)
- `MEDICATIONS` is "1" on staging.
- `HEALTH_PARTIAL_CONTEXT` and `HEALTH_INVENTORY` differ between production and staging.
- The removed volume setting is still read in prep, check-backs and the outbox.
- Three switches are never read: `EVENT_PUSH_PER_DAY`, `PROACTIVE_INTERRUPTS_PER_DAY`, `PROACTIVE_GAP_MIN`.
- 57 of 152 staging switches gate the 26 entry paths; the old path keeps them until retirement.

## The Claude Code pattern: the owner can always talk to Waldo (decision 1, binding)

- B: One brain run at a time per owner in `OwnerDO`; it is the only writer of memory, chats and approvals.
- B: The brain never does long work inside its own run. Research, reading many mails, drafting, backfills and reviews are handed to a task worker (`TaskWorkerDO`) or a Workflow, and the brain run ends at once, saying what it started.
- B/C: The owner's chat keeps going while that work runs, on every surface, exactly as Claude Code lets the user talk while a background agent works. A worker's result lands in the inbox as a fact; the brain picks it up on its next run and tells the owner, like "the background task finished".
- B: An owner message never waits behind Waldo's own background thinking: during a wake it fences the wake at its next safe point and goes first; during a chat turn it joins that turn.
- B: Workers hold no memory and have no send or approve tools; they return results or proposals, and the brain applies each once. The owner can ask what is running and stop it.
- B: Today only owner chat uses workers (`start_task`, `WALDO_ASYNC_TOOLS` on in staging); wakes, Brief, triage, prep and check-backs run inside `OwnerDO` and block chat. Moving all of them out is part of workstream B.

## Cloudflare feature set for the harness (decisions 8, 12-15, binding)

Adopt now:
- A: Queues for every webhook (Gmail, Calendar, WhatsApp, iMessage, app sync), at-least-once, dedupe key from the provider, dead-letter queue with its own consumer and alert on every queue, batching per owner.
- A/B: Workflows for long fixed pipelines (mail/calendar 15-day backfill, deep health backfill, weekly spot review); instance ID from owner + job + window as the idempotency key; `step.sleep` and `waitForEvent` for long waits; results go to the brain as proposals.
- B: Durable Objects: one alarm per object, so one job table with a self-re-arming alarm; every handler safe to run twice; re-arm after failures (alarms stop after 6 retries).
- B: `TaskWorkerDO` for model work in the background (existing; 5 profiles: reader, errand, web, private, code-disabled).
- C: Hibernatable WebSockets on the owner's Durable Object for the live app channel, plus APNs/FCM silent push when the app is closed.
- A: Email Workers for inbound email to Waldo.
- A: Cron Triggers only as a fallback sweeper that restarts owners whose alarm died.
- A/B: DO SQLite FTS5 for search over mail facts, notes and the life model.
- Existing and kept: R2 for artifacts, Browser Rendering for errands.
- A: Observability: one trace ID from webhook to brain to delivery; alerts on queue backlog, DLQ depth and watch expiry. Workers Analytics Engine for bounded counters only, no health values, if verified.

Later:
- Vectorize (owner-ID metadata filter, not namespace per user; 50k namespace cap), when evals show keyword search misses.
- AI Gateway (provider fallback, per-owner cost), when off direct-API credits.
- Containers / Sandbox for the code worker profile.
- Hyperdrive for Supabase reads, if health-plane reads are slow.

Not adopted:
- The Agents SDK as a base class: it would add a second brain. Copy its scheduler design and state-sync idea only.

Verify each limit against current Cloudflare docs before relying on it; the research pass fetched them on 29 Nov 2026.

## Later rulings, 29 November 2026 (supersede anything above that conflicts)

- B/C: Form is ONE curve with no separate body, mind or cognition parts shown or stored as layers ("Form should encompass all things together"). Inputs still include body, daytime state and the feel tap; the output is a single number and a single curve with windows. Weight stays beside Form (design C). Any part-share structure (form.v11 parts) is internal at most and never a separate layer in contracts or the app.
- A: Backfill and bulk reads run on the cheap model (Haiku); this supersedes the 28 Nov one-model-everywhere ruling for backfill only.
- Linear: HEY-280, 281, 373 and 465 closed as Canceled.
- Security checklist amended in waldo-brain (Pin4sf/waldo-brain#70) to match the health rulings; remirror into `.claude/rules/security-checklist.md` here once it merges.
- Open: Drafts and Sent as new-mail facts; where the first constellation after onboarding lives (old welcome pipeline #2240-#2242 vs the life model's constellation kind; goal in the quest book vs projects and open loops). Do not build either until the owner rules.

## First constellation and life-model storage (owner ruling, 29 November 2026; supersedes conflicting lines above)

1. B: One living map per owner, growing with new data and nightly. The first report is a dated snapshot at the end of onboarding; only owner corrections change it.
2. B: The life model lives on the existing tables (claims, constellation_nodes and edges) with additive fields. `life_entries` is dropped; the hold on B's storage work is lifted.
3. A: Backfill windows: mail 30 days, full text read by a cheap-model worker, keeping only what Waldo learned (supersedes decision 11's 15 days for mail); calendar 15 days back plus everything ahead; health as far back as exists with `long_history` consent. The 90-day ingest cut is lifted by a new migration from A, written but not applied.
4. B: The first constellation is the first loop run, triggered when the onboarding core set is answered; each later onboarding batch starts another run. Workers extract spots; the brain joins them into the map. Welcome caps become cost backstops only.
5. C: What the owner sees, in order: progress per source, then the summary with open questions, then the tour, then the first constellation and first report.
6. After the core rebuild (filed in Linear): connector suggestions during onboarding, `.md` memory import, the app's contacts permission step.

## Health intake (owner ruling, 29 November 2026)

1. Health is core: phone health permission and Waldo's use of it are a core onboarding step, asked in plain words. Declining keeps the check-in path and never blocks; no invented readiness. "Never asked" exists only for existing owners, who are asked on their next app open.
2. First pass: the full phone and wearable history is ingested at onboarding. A one-time intake run on the main model explores it through an aggregation tool over the health plane (code sandbox later) and writes baselines and patterns in words to the life model's health departments. Numeric baselines stay in the health plane.
3. Retention: raw history stays in the health plane, with no cap, while long-history consent stands; the owner can delete it at any time; withdrawal returns to 90 days. `HEALTH_PLANE_AMENDMENT.md` states this before the longer retention ships.
4. Oura is excluded from the bulk path unless its terms allow it (AI use only through its connector, no caching).
5. To check: privacy counsel confirms that the core-step consent with a decline path meets health-data consent rules.

## Cleanup now (owner, 30 November 2026; supersedes decision 9 rollback wording)


What this means: once the old path is deleted, the build runs the one loop whether or not the ONE_LOOP switch is set. Deploying the integration branch IS the cutover. Rollback is code-level: tag pre-one-loop-2026-11-30 = f2f9643ca (the live staging build, Worker e84b19aa-be1b-42d9-9687-9c33564f88ca).

Rules for every deletion:
1. Inventory first. Use docs/planning/RETIRE_INVENTORY_2026-11-30.md (a71569217). For every symbol you remove, grep for imports, dynamic callers (executor maps, string job kinds, console commands, route tables), tests and wrangler vars.
2. Persisted state survives the deploy. Schedule rows (heartbeat, pre_activity_spot, brief, patrol), queued machine-job rows, KV keys and DO tables already exist for real owners.
   - A retired schedule kind or job kind keeps a tiny drain handler: delete the row, log one line, never throw.
   - Do not DROP any DO table or column, and do not delete KV keys, until the clean week.
   - Every forget/erase path that clears an old table stays until that table is dropped, so an erase still erases.
3. App surfaces stay.
   - Installed builds pin health 5 and chat 7, and app.v1 is additive only.
   - Keep routes and accept old fields (for example the volume setting) and ignore them.
   - Exported contract symbols in packages/contracts are removed only if nothing outside the runtime imports them (check waldo-app's vendored copy). Otherwise mark them deprecated and leave them.
4. Migrations stay additive. No data drops.
5. Wrangler var removals go in the same change and are called out in the commit and the PR. They only take effect when the owner approves the deploy.
6. Tests:
   - Old-path tests go with the old path.
   - A shared module's wording-pinned tests are rewritten to assert behaviour, not deleted.
   - Keep pins that are contracts: error codes, wire fields, and fixed lines the owner reads by design.
7. Hot files (channels/owner-do.ts, channels/owner-turn.ts, channels/approvals.ts, llm/provider.ts) have ONE writer: lane B. Other lanes delete their own leaf modules and send B the exact call-site lines to cut, or rebase onto B's head and keep their hot-file hunks tiny and separate. Never two lanes editing the same region.
8. Each commit says what it deleted, what replaces it, and the grep that proves there are no callers left. Typecheck and the affected tests pass before you push.
9. Still off-limits without the owner: applying migrations, deploys, switch/wrangler changes taking effect, merges to beta-mvp or main, cloud changes, deleting user data.

Rollback (D7): there is no old path kept for a rollback week. Rollback is the tag `pre-one-loop-2026-11-30` (f2f9643ca) or `main` (frozen at 08ec7401e), plus migrations that only add. Before any deploy, the integration session drills that the old build survives state the new build wrote.

## The model is owed its context (owner rulings, 30 November 2026; supersede anything above that conflicts)

**Principle.** The model sees everything the owner has authorized: their mail (strangers' mail included), attachments, Drive, calendar, history and memory. Safety lives at the fences (auth, secrets, canaries, egress, schema, dosing, cards for payments, credentials, deletion and third-party actions after outside content, the owner's own settings, spend and loop backstops, health readings never copied into long-term memory, forget and erase). Nothing else may hide, cut or cap what the model reads. Large data is paged or stored with a pointer, never silently cut. Count caps become the one monthly spend budget per owner (the $15 target, the $50 hard stop). A guard script flags any new cap, withholding rule or tool-hiding filter outside the fence list, so a reviewer must justify it. The reviews behind this ruling are `CONTEXT_SWEEP_2026-11-30.md` and `ADR_AUDIT_2026-11-30.md`.

Rulings:
1. **Mail and calendar learning is used.** Claims learned from mail and calendar join what Waldo holds about the owner on Waldo's judgment, labelled with their source; the owner corrects. No confirmation step. The nightly source pass may add, revise and retire Waldo's own entries; the owner's entries win.
2. **Strangers' mail reaches the loop in full,** marked as outside content. Replying or acting toward a stranger needs a card the first time; after that they count as known.
3. **Only strangers' content taints a run.** Mail from people in the owner's People map does not make a run untrusted.
4. **Tool results carry across turns (B12, option 3).** Full results for 3 turns, then the opening plus ids, then a stub with ids. Ids are never lost. Taint is computed from what is in context now.
5. **Window size follows the model.** Sizes come from the active model's spec, never a fixed constant, so the harness works the same on closed, fine-tuned and open-weight models. On today's 1M-window model: chat history up to about 120k tokens with hour-long caching, raised toward 200k after cost per turn is measured on staging. Up to 500–600k is allowed later. The compaction summary is about 8–10k tokens. Old tool results are cleared before anything is summarised. Background job prompts are paged, never middle-cut.
6. **Memory is markdown files plus the database.** Waldo's profile of the owner, its notes, the life-model summary and the constellation are markdown files Waldo rewrites. Every revision is kept in the Durable Object's SQLite. They are small and cached on every run; the rest is found through search over SQLite full-text indexes. Large outputs go to R2 behind a pointer.
7. **Memory workers read the sources.** The weekly review, the nightly passes and the constellation join may read mail, calendar and health before they strengthen or retire a claim, and they read a whole week, paged.
8. **Health.**
   - Health in the owner's own mail and web reads (for example, lab results) reaches the model. It is never written to memory from that path.
   - Workers may read health.
   - What the owner states about their own health may be part of standing memory, as dated statements that survive summaries.
   - "Never asked" consent means off: Waldo asks once per source at onboarding.
   - Waldo raises health unprompted when it changes the day's plan and otherwise folds it into the Brief. This is an evaluated intent, not a coded rule. Waldo may research and set its own protocols.
9. **Quiet hours hold sends only.** Waldo keeps reading and planning overnight.
10. **Scheduling.** Loop runs sort first. A failed loop run retries with growing waits instead of a 24-hour quarantine, and every quarantine is logged with its reason for review.
11. **Notes about people close to the owner** ("time with your sister restores you") are Waldo's own reads; the owner's correction wins.
12. **CRS** is deprecated now and deleted once the app stops reading it.
13. **ADRs.** Four new ADRs replace most of the superseded set: one loop with facts and fences; one tool catalogue with authority checked per call; approvals and cards; the life model. The rest are marked superseded or amended. See `ADR_AUDIT_2026-11-30.md`. ADR-0008's per-trigger tool ACL is amended per B15.
14. **Everything rated FIX in the sweep is fixed,** together with the items above: Drive reads, attachments, calendar descriptions, all mail tabs in chat reads, person matching by the People map, health reads over longer spans, files and tasks bounded by size or spend instead of counts, the keyword rules in the why trail, calendar titles and the browser, and the prompt's fixed counts (B10).
15. **Forget is found by judgment, then confirmed.** When the owner asks Waldo to forget something, the model finds the candidates across every store (memory, notes, told-today, tool results, the life model, the constellation). It shows the owner what it will forget ("I'll forget these 4 notes"), and deletes on their yes. Exact text matching stays only as a fallback. Substring matching that over-deletes (CONTEXT_SWEEP N44) goes. Erase of everything stays unconditional.

## Memory layout: a small card and index at the top, the rest read on demand (owner ruling, 19 December 2026; supersedes ruling 6 of 30 November where they conflict)

The four core memory files no longer load whole on every request. The top of every request is fixed, in this order: the tools; the instructions every owner shares (every principle, including reading on demand); the owner's card and the index; the history; then the tail. Nothing that changes per run sits above the history.

1. **The card (~2K tokens, always loaded)** is the profile file. It holds:
   - who the owner is: name, role, the shape of their day, home zone and who they care for;
   - standing preferences, as owner lines;
   - their goals now, plus the current experiment and its pass mark;
   - the health frame: their wearables and how far to trust each, baselines in words only, stated conditions, and medicines and limits, each dated, plus the week's capacity against its load;
   - the inner circle, 5 to 10 names.

   The vocabulary is Capacity, Load and Form. A card over its budget is shown whole, with a request to move content and condense; code never cuts it.
2. **The index (~1K tokens)** has one line per place, saying what it holds and when to read it: the people map, the full health file, Waldo's working notes, the constellation, projects and open loops, topic files, `search_episodes`, live health readings, `told_today`, calendar and mail.
3. **"Now"** is what is on the owner's mind plus any temporary state, kept in `owner/now.md`. It rides each run's or turn's own message, after the history. The note pass after a run writes it and changes the card only when something lasting changed.
4. **Everything else is read on demand.** Content moves into the files the index names; nothing is dropped.
5. **Changes are appended.** A change to the card or index after the history began is shown as a short note at the end of the newest message, after the owner's message or the run's opening text. It is folded into the top only when the history is rewritten anyway: a stepped cut, a compaction, or an expired cache.
6. **`memory_files` gains `str_replace` and `insert` line edits** (as in Anthropic's memory tool). Whole-file writes stay. Owner-line protections and revision checks apply to every edit.
7. **The nightly and weekly review workers may propose open questions.** These go to `owner/open-questions.md`, which the index lists. The brain asks one when it fits and says why. No code cap or gate.
