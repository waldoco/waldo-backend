# Rebuild checklist, 29 November 2026

Live status is in the Linear document 'Rebuild checklist: one loop (live)' (P-HEY-4); this file is not updated.

This is the one list for the one-loop rebuild. Only the integration session edits this file (owner ruling, 29 Nov). Lanes report the ticks for their own items, each with its commit; the integration session updates the file once that commit has been read on origin. No lane branch edits this file. A tick means checked, not claimed. The rulings are in [REBUILD_RULINGS_2026-11-29.md](REBUILD_RULINGS_2026-11-29.md): "d7" means decision 7, "FC" the first-constellation section, "CF" the Cloudflare section.

How the status was taken:
- Read in source at `e7c4b92c5`, which holds all three lanes' work, on 29 Nov at 16:45Z.
- `[x]` built and read in code, `[~]` partly built, `[ ]` not started, `[?]` not checked yet.
- Built is not verified. Nothing has been integrated, passed the full wall or run on staging.

**Done means:**
1. `ONE_LOOP` is on in staging.
2. The acceptance scenarios pass.
3. One clean week has passed.
4. The old path is deleted (section 3).

## Who builds what

| Stream | Owns | Session | Branch |
| --- | --- | --- | --- |
| A | Data and ingress | Rebuild A (`local_c38d5c56`) | `claude/rebuild-data-f60491` |
| B | Loop, reasoning, life model, Form | Rebuild B (`local_39e21389`) | `claude/rebuild-loop-523a28` |
| C | Output and app sync | Rebuild C (`local_965999a3`) | `claude/rebuild-output-bef594` |
| D | Integration and cutover | Integration (`local_87e77d4c`) | `claude/rebuild-integration` |
| E | Retire the old path | Not assigned; starts after the cutover week | new branch from integration |
| App | Sync client (Ashish), screens (Suyash) | App sessions | waldo-app |
| Ops | Safety and accounts that block real users | Shivansh and the owner | not a lane |

## 1. Foundation: the always-on loop

Everything in this section must exist before the cutover.

### 1.1 Events in (A)

- [x] A1. Every webhook is verified and queued with the provider's dedupe key. A dead-letter queue has its own consumer (d13).
- [~] A2. Alerts on queue backlog, dead-letter depth and watch expiry, plus batching per owner (CF). Built: per-owner batching, backlog and dead-letter alerts (`b368f00e8`), watch counters written (`db2d5b8c7`). Open: only the Cloudflare notification rule, an owner item (O5).
- [x] A3. Every mail on every account is a fact; only Spam and Trash are dropped. Gmail push becomes a fact. Mail state is keyed on historyId (d7).
- [x] A4. A slow mail safety sweep under `ONE_LOOP`, at most once every 6 hours; the old sweep stands down (`f685a5fcb`, `65f11902c`).
- [x] A5. A calendar watch failure logs Google's reason, and a failed renewal keeps the live channel record (d12, `9bb5b9f51`).
- [x] A6. Inbound email through Email Workers. WhatsApp, iMessage and app health notices go through the queue.
- [x] A7. A health fact, with no numbers, when data lands (d6). Every day a recompute changes is a `health_changed` fact; the six reasons are tags, and `health_proposals` no longer gates it (#2328).
- [x] A8. Backfill Workflow: mail 30 days, calendar 15 days back and 365 ahead, on the cheap-model role (FC 3, d24).
- [~] A9. Long health history: the migration is written (36 months with consent, 90 without). **Not applied; needs the owner's go.** Update `HEALTH_PLANE_AMENDMENT.md` before the longer retention ships (d6).
- [x] A10. Contacts and location storage and endpoints, behind `PHONE_CONTEXT`. People seeded from contacts. The owner object serves and reads the phone book (search_contacts, person_view, known senders, inventory, forget), and `PHONE_CONTEXT` is on in staging (#2333).
- [x] A11. Onboarding facts and progress per source (FC 3, 5).
- [x] A12. Owner heartbeats and a Cron sweeper that restarts dead alarms. The migration is **not applied**.
- [x] A13. One trace ID from webhook to brain to delivery (d12): on the fact, the run outcome and the log line; the delivery carries the run's trace (`0ee22cea8`, `65f11902c`).
- [x] A14. Deletion across stores (d12): inbox, R2, Workflow state and outside storage; no dead letter or spill is kept for an erased owner (`db2d5b8c7`).
- [x] A15. Full-text search over the inbox (d14).
- [x] A16. A model-use purpose for health in the consent ledger (A with C): `model_processing` in the ledger; withdrawal writes off before the ledger call and fails closed; `healthModelUse(kv, now)` returns on, off or unasked (`db2d5b8c7`); consent screen row with no default (`84c940cfa`). Per-tool refusal is B34.

### 1.2 The run (B)

- [x] B1. One schedule table with a self-re-arming alarm. Brief, Check-in and Close are seeded as a baseline the model can move, skip or add to (d2, d12).
- [x] B2. A run lease, so one run per owner at a time. Loop breaker at 60 runs an hour, read by delivery (d2).
- [x] B3. The run context (d3):
  - standing files;
  - every new fact, unfiltered, paged at 50;
  - an inventory naming the tool that reads each thing.
- [x] B4. Outcomes: speak, act, defer, or silent with a reason, checked by schema. Plus timers (d19).
- [x] B5. A merge window, so a burst of events makes one wake.
- [x] B6. Under `ONE_LOOP` the old proactive jobs stand down: the general wake, the heartbeat tick with its sweep, check-backs and prep, the Brief, and the health patrol.
- [~] B7. An owner message fences a wake between tool calls (d1). `777de760a` is local and not pushed.
- [x] B8. Background task results come back as inbox facts. Loop runs can start, check and cancel tasks (d1).
- [~] B9. Long work leaves `OwnerDO` (d1, d7):
  - done under `ONE_LOOP`: the nightly memory pass, the source read and the constellation join run as worker jobs from the loop's life_review timers (`722eb3532`);
  - stranger mail goes to a reader worker (in flight, local only).
- [~] B10. Rewrite the behaviour prompt (HEY-331, 332, 334–338, 424, 425). Done by S7 on 2 Dec:
  - the instructions review (#2403);
  - the job, escalation and runs between messages (#2421);
  - contradictions and stale lines removed (#2425);
  - one map of where the person needs help, with owned commitments (#2429);
  - tool descriptions and the night line (#2432);
  - what's ahead (#2438);
  - day-run purposes, plus `docs/planning/INSTRUCTION_TUNING_HANDOVER_2026-12-02.md`.

  What's left is instruction tuning against traces:
  - a short cached base;
  - the lens, already in from #2263;
  - fences stated as facts, with dosing, credentials, egress and cards kept;
  - act-then-tell;
  - skill index lines;
  - "Form", not "Readiness".

  Delete the judgment rules rather than rewording them. Scenario tests on outcomes, not wording.
- [ ] B11. A frozen RunSpec replaces the 16-argument `prompt()` and the mutable closure fields (harness review P1).
- [x] B12. Tool results persist across turns, with a pointer to re-read when a result is too long. Never a silent drop (HEY-418). Checked 8 Dec at `2108644a0`: turn rounds carry beside each reply; old results become stubs naming `read_tool_output` (`conversation/tool-rounds.ts`), long outputs page through the offload store.
- [x] B13. Context ceilings enforced, and compaction on every surface (HEY-329, 330, 428, 524). One step in `runToolLoop` for the owner's turn, loop runs and task workers: past the rounds one request carries, or at a ceiling refusal, older rounds become the model's own summary and each result keeps its `read_tool_output` id.
- [ ] B14. Thinking and effort where planning happens (the Brief, the weekly review, the first constellation), with reasoning kept across tool calls (HEY-343).
  - Waldo sets the effort of the runs it starts with end_run's `effort` op, and an `add` timer may carry its own for one run. With none set, a run asks for what it did before. The high-versus-medium comparison on real inputs is still to do.
- [x] B15. One tool catalogue for every run, with authority checked on each call, including calls through `use_tool` (d4): Checked 8 Dec at `2108644a0`: `use_tool` resolves to the named tool before `dispatchTool`, meta-tools and unknown names refused (`tools/loader.ts`); tests `run-tool-authority`, `one-catalogue-widening`, `propose-action-use-tool`.
  - an authority table in the PR;
  - a security review people can see;
  - no self-merge.
- [x] B16. Tool promotion is stopped under `ONE_LOOP`, and the model sees a thrown handler's real error (d4, HEY-440).
- [x] B17. The cache marker sits before the per-owner text. Prefix guard test in PR #2267, still open.
- [ ] B18. Measure the cache hit rate for each run kind.
  - Each `model_served` log line now carries its trace and splits the prompt into cached, 5-minute writes, hour writes and uncached. The trace joins `loop_run_start`, which names the trigger. The table waits on a staging deploy.
  - Chats on every surface and the runs Waldo starts now send one head (tools and system prompt) and one history, so each reads the other's cached prefix. A run's goals, life model summary and end instructions ride its own message, after the history. On a 100K-token history (`one-cached-head.test.ts`, Sonnet 5.5), the first chat after a run went from $0.39 to $0.017, and a run after a chat from $0.33 (run cache cold) to $0.020. A warm call costs about $0.002 more, because the per-call text after the history is written each time; a warm run→run in `loop-cache-replay.test.ts` went from $0.054 to $0.061.
- [x] B19. Quiet hours and "follow-ups off" are the owner's fences. Night is context, not a code hold (d2).
- [x] B33. Owner-asked sends bound to the recipient the owner named, checked before dispatch, with tests (HEY-391). Checked 8 Dec at `2108644a0`: `RecipientNotNamedError` before dispatch (`tools/live/agent-mail.ts`); `test/owner-asked-send-loop.test.ts`.
- [x] B34. Every health read tool refuses when health model-use consent is off or withdrawn, including through `use_tool` (fence). Checked 8 Dec at `2108644a0`: `gateHealthReads` wraps every health read, `use_tool` included (`tools/health-gate.ts`); `test/health-gate.test.ts`.

### 1.3 Memory and the life model (B)

- [x] B20. The life model lives on the existing claims and constellation tables. `life_entries` is dropped (FC 2).
- [x] B21. Waldo can't overwrite what the owner set (d11). `correct()`, `retire()` (refuses a non-owner caller on an owner entry) and `combine()` (refuses pinned or owner entries) are guarded (`memory/claims.ts`).
- [x] B22. Revision history can be read and restored from "What Waldo knows". Checked 8 Dec at `2108644a0`: `/app/v1/knows/history` and `undo_revision` (`memory/owner-edits.ts`, `memory/revisions.ts`); `test/knows-revisions.test.ts`. The app screen is app work.
- [?] B23. Every entry has: claim, evidence pointers, confidence, last checked, status, and who set it (d11).
- [x] B24. Health departments as kinds, each with a baseline in words. Synced readings stay out (d11). Checked 8 Dec at `2108644a0`: `memory/health-baselines.ts`, the `healthDepartment` set in `memory/claims.ts`; `test/health-department-baselines.test.ts`.
- [x] B25. Workers get a compact brief with the relevant claims. The brain rejects proposals that conflict with stronger evidence. Checked 8 Dec at `2108644a0`: `memory/worker-brief.ts` (area inventory plus the claims a task names, no relevance selection); `memory/memory-pass.ts` refuses proposals on an owner entry or against stronger newer evidence.
- [~] B26. A weekly review worker that strengthens, revises or retires spots, and turns reactions into preferences and skills (d16, d17). Wired to the loop's week timer (`722eb3532`). It now starts with the run's inventory and every read in the catalogue (less egress reads, run controls and location points), works across health, calendar, mail, screen time, places, people and open loops, and writes what it connected as pattern entries (`connect`).
- [x] B27. The first constellation is the first loop run on `complete` (done). The dated first-report snapshot is wired (`onboarding/first-report-after.ts`, called from `owner-do.ts`; tests `forget-first-report`, `one-loop-first-report`) (FC 1, 4).
- [x] B28. Joining spots into the map is a brain step, not the nightly code pass (`722eb3532`: a worker proposes, the brain applies once).
- [x] B29. Owner edits from "What Waldo knows" are applied as owner entries.

### 1.4 Output (C)

- [x] C1. Told-today: one table, written by the outbox and by ingress, read on every run (d5).
- [x] C2. Delivery keeps only fences, with no cap (d2):
  - auth;
  - egress after outside content;
  - opt-out;
  - quiet hours;
  - the WhatsApp window;
  - the breaker.
- [x] C3. Live WebSocket with the version handshake, plus silent push (d8).
- [x] C4. Cards and questions resume the same run (d20); a card edit is recorded in told-today as the owner's edit (ONE_LOOP, `5c46519aa`). A loop run that ends with a card waiting keeps its tool rounds as a checkpoint, keyed on the card's (origin_run_ref, origin_call); once the owner decides, the next loop run carries on from those rounds with the card's call answered by the decision (`tasks/loop-checkpoint.ts`).
- [x] C5. Reactions, including WhatsApp and iMessage tapbacks, count as feedback on one message (d17).
- [x] C6. Activity log route (d18); silent, defer and held outcomes go to the activity log with their reason (`5c46519aa`).
- [x] C7. A consent screen per source: use, retention, on/off and delete (d22).
- [x] C8. The Form day view route and the one-time `constellation_first` push (d23).
- [x] C9. Backend for the summary, the tour and the first constellation screens (FC 5). The first-report route and store exist (`output/first-report.ts`); `dd221f7ab` makes `takeFirstReport` the only snapshot trigger and sends the one-time constellation-first notice through the outbox.
- [x] C10. Cost per owner tracked (d24); the admin spend view shows each owner against the $15 target and $50 ceiling.
- [x] C11. A pause the owner can reach: GET/POST `/app/v1/pause`, capped at one week (HEY-390).
- [~] C12. The undo-send hold (1 December ruling): every approved send waits `UNDO_SEND_HOLD_MS` (0 in both until the app reads approvals 10, then 10 s in staging), and undo stops it from the app (approvals revision 10, `sending` with `undo_until`), the chat Undo button, or `raise_approval` undo in the owner's words. Goes to [x] once the app reads revision 10, staging is set to 10000, and the owner-turn time is measured against it.
- [~] C13. What Waldo is keeping an eye on (HEY-318): GET `/app/v1/watching` lists everything Waldo plans to come back to: its own open follow-ups from the loops store (`kind: 'loop'`) and the check-backs its runs set through end_run timers or a deferred run (`kind: 'timer'`), with `next_look_at` for its rhythm, which is never an item. `/close` and `/move` change either; a move re-places the wake and a close cancels it. Open: app #294 takes the `kind` and `next_look_at` fields; shown in the app on staging.
- [~] C14. Phone calendar details (HEY-473): device_calendar revision 2 carries invitees and their answers, organizer, notes, meeting link, the owner's answer and repeat rule, kept only under calendar consent copy 2 (stripped under copy 1), read by query_phone_calendar, never in a fact; a snapshot counts the events the phone dropped, and none of them reads as cancelled. Open: the app sends them under copy 2.
- [~] C15. The owner picking up the phone (HEY-345): POST `/app/v1/device/unlock` (device revision 2) is one `unlocked` device fact, with how long the phone sat locked when known; unlocks within thirty minutes coalesce. App opens were already `app_open` facts. Open: the app sends unlocks.

### 1.5 Health and Form (B)

- [x] B30. Form design C: one curve, Weight drawn beside it.
- [ ] B31. Check the Form literature's citations, then amend ADR-0081 (HEY-359).
- [ ] B32. The open Form rulings in research doc section 6.2. These wait on the owner.

## 2. Integration and cutover (D)

- [ ] D1. Merge A, then B, then C into `claude/rebuild-integration`.
- [ ] D2. The loop-breaker test across B and C, at merge.
- [ ] D3. Fast gate at the exact SHA: typecheck, guards, one smoke owner turn.
- [ ] D4. Run the full wall once and classify every failure. It doesn't block, but it is read.
- [ ] D5. The owner's go on the four migrations, the deploy, and `ONE_LOOP` on in staging.
- [ ] D6. Run and report the acceptance scenarios: the five in HEY-488, the multi-day misses in HEY-253, and the too-chatty eval.
- [ ] D7. One clean staging week, with the old path kept for rollback.
- [ ] D8. Remirror `security-checklist.md` once Pin4sf/waldo-brain#70 merges.
- [ ] D9. Close the 20 `close-at-cutover` tickets, each against an observed staging result.

## 3. Retire the old path (E, after D7)

- [ ] E1. Delete the old executors:
  - the general wake;
  - the heartbeat tick, with the sweep's prep and triage;
  - the health trigger (done: `health/trigger.ts`, its patrol run, `HEALTH_SOLO_NOTICE`, the `health_proposals` kind and its mode are gone; a health change reaches the loop as a fact, deduped by `health/change-facts.ts`; `claude/health-trigger-retire`);
  - Brief revision;
  - announcements;
  - failure, pause and event notices.
- [ ] E2. Delete the two-stage jobs: the reader worker plus apply turn.
- [ ] E3. Delete the per-job prompt modules: day cards, update cards, machine-job briefs, capacity, and day shaping.
- [ ] E4. Delete the duplicated checks:
  - `NIGHT_RULE` (done: night is information for every owner, the hold and switch cut, E4 commit);
  - the volume branches;
  - the class caps and send budget;
  - the interrupt book's holds (done: `interruptions.ts` and `PROACTIVE_GATE` owner limits deleted, E4 commit).
- [x] E5. Delete relevance selection, so nothing in code chooses what a run sees:
  - the composer's selection and recall scoring (done: the composer's skill and recall stages, `recall.ts`, `skills.ts`, `sqlite.ts`, `lifecycle.ts` and the empty `<memory-context>` section are deleted; an older claim reaches the model through its own `read_memory` call, and the skill index still reaches every run through the skill catalogue, `claude/e5-no-code-recall`);
  - the 3-day health-tool window (done: `healthSharedLately` and its write-only marker deleted, same branch);
  - the per-path "what changed" text (done in collapse part 3; `prompt/run-context.ts` carries no such text).
- [~] E6. Retire the 57 path switches and the 3 that are never read. `ONE_LOOP` becomes the only path, then the switch itself goes. Done for `ONE_LOOP`: the loop is the only path and the switch is gone, along with `WALDO_SECOND_MESSAGE`, `WALDO_ASYNC_TOOLS` and `WALDO_TASK_PICKUP` from config (#2307, `f24206d6e`); the old path's code goes in part 4. `WALDO_LIGHT_CHAT`, `WALDO_TOOL_SEARCH` and `PROACTIVE_OVER_TELEGRAM` are retired with their code, and the owner's `interruptions_per_day` is gone (switch audit, `claude/switch-retire`). Follow-ups off holds only the message, never the run (#2346). The overnight memory pass always runs: `nightly` leaves the tool, the console and the app's switch list and stays a stored app.v1 kind that gates nothing (`claude/nightly-always`). `WALDO_LEAN_SCHEDULED` and the lean scheduled view are retired with `LOOP_CHECK_BACK_TOOLS` and `DAY_CARD_TOOLS`; a run Waldo starts reads the ordinary job view (`claude/lean-retire`).
- [x] E7. Cut the welcome pipeline's caps (#2240–#2242) down to cost backstops. Checked 8 Dec at `2108644a0`: `a12aae20c` deleted the welcome stages; `onboarding/welcome.ts` keeps only the read side.
- [x] E8. A shrink-only size guard on `owner-do.ts`, `owner-turn.ts`, `approvals.ts` and `provider.ts`. Checked 8 Dec at `2108644a0`: `scripts/guards/guard-hot-file-sizes.mjs` with its baseline, in the verify:guards chain (`e822be317`).
- [ ] E9. Replace the wording-pinned tests (about 990) with scenario tests and one prompt snapshot.
- [ ] E10. Close the 9 `retire-at-cleanup` tickets.

## 4. App (waldo-app)

- [ ] P1. Re-pin to health 15 and chat 11 (app #319, HEY-490).
- [ ] P2. Answer the backend's sync request. Background sync on iOS and Android (#291, #310, HEY-479). Backend side ready: sync revision 2 adds the pull topics (health_ingest, phone_calendar, contacts) and the `x-waldo-sync-seq` echo, and an answered ask becomes a `phone_sync_answered` fact; the app's half is in `docs/app/ON_DEMAND_SYNC.md`.
- [ ] P3. The live socket client and handshake.
- [ ] P4. Screens:
  - Form;
  - the activity log;
  - "What Waldo knows", with edit and restore;
  - skills;
  - editable cards;
  - consent per source;
  - onboarding progress, then summary, then tour, then first constellation.

## 5. Ops and safety

No lane owns these, and they block real users.

- [x] O1. Every Anthropic call failed on staging (HEY-525). Fixed by a key reset, not code; staging served 616 loop runs on Anthropic 4–7 Dec.
- [ ] O2. Cloudflare log volume before log billing starts on 1 Dec (HEY-291).
- [ ] O3. Safety and privacy (HEY-296, 297, 299, 413, 487, 504, 505):
  - `MEDICATIONS=1` with no dosing check;
  - the staging egress allowlist is `*`;
  - staging shares the production file bucket;
  - health logs are written without a consent check;
  - withdrawing health consent disconnects the provider;
  - per-kind model consent and a provider DPA;
  - a crisis protocol.
- [ ] O4. Tests that read the real clock (HEY-284). The Supabase SQL token returns 401 (HEY-506).
- [ ] O5. Owner accounts (HEY-410–417):
  - Langfuse plan;
  - the APNs key, which silent push needs;
  - a WhatsApp payment method, because every proactive WhatsApp send fails with 131042;
  - Google OAuth verification;
  - Android signing.
  - the Cloudflare notification rule for queue backlog and dead-letter alerts (A2).

## 6. Open owner rulings

- Do Drafts and Sent become new-mail facts?
- How does Form relate to the cognitive-readiness score?
- Explicit acceptance of decisions 22–24.
- The Form research doc's section 6.2.
- Health model-use for an owner never asked: on with body data shared, or off until asked?
- Health history horizon with long-history consent: 36 months (lane A's proposal) or no limit while granted?

## 7. After the foundation

These are the pillar deep dives, not part of the cutover.

- Connector suggestions in onboarding, the `.md` memory import, the contacts permission step (HEY-486).
- Each pillar against how other agents do it: mail, calendar, health, memory, reasoning, delivery.
- Health depth (HEY-499, 501, 502, 463):
  - baselines that know the menstrual cycle;
  - which day a night belongs to after a flight;
  - a health outcome metric;
  - quest experiments.
- Phone signals and the Android Health Connect gaps (HEY-344–346, 350–352, 467, 473, 479, 481, 491–493).
- Existing app screen bugs (HEY-400, 468–478, 480).
- Later Cloudflare pieces: Vectorize, AI Gateway, a code sandbox, Hyperdrive.
