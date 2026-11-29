# Rebuild rulings, 29 November 2026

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
| 9 | Delivery | New integration branch; three parallel build sessions (data and ingress, loop and reasoning, output and app sync) on disjoint files, orchestrated by one session. Fast gate before any staging deploy: typecheck, guards, one smoke owner turn at the exact SHA. Full wall and evals are not blocking. Cut over behind one switch; old path kept one week for rollback, then deleted. |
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
