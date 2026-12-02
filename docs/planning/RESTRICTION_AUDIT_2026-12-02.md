# Restriction audit: where code still decides for Waldo's model, 2 December 2026

Lane S4, read-only. Read at integration `e5d943da7` (`claude/rebuild-integration`, 2 December 2026). Paths are under `packages/runtime/src` unless they start with `packages/`. It extends §7 of the [harness reading guide](HARNESS_READING_GUIDE_2026-12-02.md) (audited at `8c995bc31`). Line numbers drift; search for the named constant.

Classes, from the lane brief: **(a)** a fence on the CLAUDE.md closed list; **(b)** a platform or API limit; **(c)** a loop or cost backstop; **(d)** privacy for logs, traces, R2; **(e)** a judgment restriction on what the model sees, reads, keeps or can do, which should go. Lanes: **S1** owns `owner-turn.ts`, `tool-loop.ts`, `worker-loop.ts`, `loop-checkpoint.ts`, `sanitiser.ts`. **S3** owns `inbox/`, `connectors/`, `memory/claims.ts`, `memory/imports.ts`, quests and the MCP card rule. Everything else is **unassigned**.

## How to read the counts

- The guard baseline records 641 matches in 160 files. The source today has **582 matches** in the same scan (the baseline is 59 above the source; `--write` was not run, see §8).
- A match is a regex hit, not a site. Comments, variable names and several hits on one line each count. The 582 collapse to about 60 distinct (e) restrictions, listed one line each in §2.
- Rough split of the 582, classified by mechanism per file with the (e) lines hand-checked: **(a) 123, (b) 197, (c) 28, (d) 44, (e) 190** (the (e) matches are the ~60 sites plus their comments and repeats). The guard sees only `runtime/src`; §2 also covers the contracts and per-run refusals the regexes cannot see.
- Not verified: no code was run; every finding is from reading source. Items marked `[inference]` need a confirming read by the owning lane.

## 1. What still selects or hides things for the model (answers to the brief's named clusters)

- **ContextComposer (25 files import from it, 13 of them under `channels/`, most only for `ownerChainRef`, `surfaceChatRef` or types).** Its relevance machinery is nearly dead in live runs. Owner turns build it through `context-composer/owner-turn.ts` with `skills` returning no rows and recall stubbed to `failed` or `skipped` (`owner-turn.ts:114-123`). The call sites pass only `health` and `ownerProfile` (`owner-do.ts:5701`, `5568`); jobs also pass `toolOutputs` (`owner-turn.ts:1041`); nobody passes `workspace`. So `RECALL_CONFIG` halls and day windows (`packages/contracts/src/memory/recall.ts:124`), `MAX_RECALL_*` (`recall.ts:37-39`), `MAX_WORKSPACE_FRAGMENTS`, and the skill selection (`skills.ts`, `skills/loader.ts:211` top-K, effectiveness floor, dismissed-today) are **dead code: delete (E5)**. *Deferred to HEY-408/409 (2 Dec): #7 (oversize health drop) is unreachable, because the derived health view is bounded by construction (`DERIVED_HEALTH_VIEW_BOUNDS`, `packages/contracts/src/health/crs.ts:223`, and `health-view-withheld.test.ts` only reaches it by forcing a mock); E5 is dead, because recall is stubbed in `context-composer/owner-turn.ts`, no caller passes a `workspace` source, 44 test files import the composer, and `packages/contracts/src/runtime/run.ts:118` still names the trigger tables.* What still selects live: (1) the health view, dropped whole when oversize (`materials.ts:367`), (2) the narrative bounds (`prompt.ts:27-30`), (3) in job runs only the first 6 carried tool outputs (`materials.ts:229`), (4) hard-coded behaviour lines in the identity and zone fragments (`owner-turn.ts` in `context-composer`, the `zone_modifier`, `mode_template`, `soul_base` strings), which duplicate the prompt.
- **Per-trigger tool ACL** (`packages/contracts/src/tools/permissions.ts:200+`). Every live run uses `trigger: 'user_message'` (`tasks/brain.ts:209`, `worker-loop.ts:185`, `owner-turn.ts:353`), so that list is the one catalogue. Computed difference of `toolNameSchema` minus `user_message`: `execute_code` (ADR-0050, no handler) and **three tools with live handlers that no trigger allows**: `update_todo`, `list_responsibilities`, `close_responsibility` (§2 item 1). The other twelve trigger lists (`brief`, `patrol`, `handoff_*`, ...) are legacy: delete with the old path (#2381).
- **Tool hiding the guard sees.** `tool-loop.ts:337` hides `propose_action` unless the run is flagged or a call needed a card (that is the card mechanism, class a), and hides `browse_*` after an `auth_failed` configuration error (a tool that cannot work this turn; low). `connectors/mcp-connections.ts:533,756` are owner grants and digests (a). `tasks/profile-tools.ts:41` `withoutEgress` is the egress split (needs a ruling, §3). `tools/loader.ts:67-68` is the core/deferred split behind `find_tools` (design, keep).
- **Tool hiding the guard cannot see (a `handlers.filter`).** `tools/eligibility.ts:9` called from `owner-turn.ts:617` removes every tool whose `eligible()` says not connected or not configured (Google, Drive, MCP, browser, agent mail, offer replies). Only Google features get a line telling the model (`messaging-behavior.ts:29,243`). This breaks "authority checked on each call, not by hiding tools" (§2 item 3).
- **Per-run refusals** (`tools/run-authority.ts`, flags in `tools/records.ts`). `ownerWord` tools (approvals, standing grants and orders, the owner's settings, medicines, sleep need) refuse a run no owner message started; `remember` is off for a chat probe, `forget_memory` is owner-turn only; `long` tools go to `start_task` when async tools are on. These are the owner's own settings and erase (a), plus run control. No per-run refusal hides health: `query_health` and `get_health` are gated only by the owner's health consent (`tools/health-gate.ts`), so a run Waldo starts reads health. The caps on those reads are in §2 item 22.

## 2. Class (e): ranked, one line per site

Rank order: whole-content drops and hidden tools first, then selection, then caps without a pointer, then caps with a pointer, then cosmetic cuts. Items 1 to 15 are the top 15. "In flight" items are confirmed and not re-analysed.

### Tier 1: the model loses the content or the tool, no way back

| # | file:line | What the model loses | Replacement | Lane |
|---|---|---|---|---|
| 1 | `packages/contracts/src/tools/permissions.ts:56-58,292` | **Corrected 2 Dec: not a hidden tool, an unwired module.** `update_todo`, `list_responsibilities`, `close_responsibility` (and `track_responsibility`) are in the ACL tables but `responsibilityBook` and `responsibilityHandlers` (`channels/responsibilities.ts:28,132`) are never constructed or registered outside `test/responsibilities.test.ts`, so the model sees none of the four. `permissions.test.ts:421-427` pins the three as withheld from `user_message` on purpose, and the responsibility protocol was retired with the second brain (`retired-durable-objects.ts:5`). Wiring it would add a second work list beside `open_loop`/`close_loop` and tasks. | **Left for HEY-409 cleanup** (delete the unwired code with its tables, migration history and contract consumers). No change now. | unassigned |
| 2 | `channels/owner-turn.ts:120,813-837` | Earlier tool results, receipts and the now-frame are dropped, not paged, when over 32 KB or when the sanitiser would alter them; the receipts line says the gate withheld workspace metadata. | Page or offload; the sanitiser's own refusals are the fence. | S1, **in flight** |
| 3 | `tools/eligibility.ts:9`, `channels/owner-turn.ts:617` | Tools for features not connected or not configured are absent for the whole turn. The model cannot try them, and for non-Google tools gets no line saying why. | Keep every tool in the catalogue; the call answers with the existing `connect` result (the loop already offers it, `tool-loop.ts` `result.connect`). Delete `eligibleHandlers`. | S1 (call site), unassigned (`eligibility.ts`) |
| 4 | `tools/live/google.ts:96,279-288,338-341`; `channels/agent-mail/turn.ts:25,73`; `memory/imports.ts:94,175-178` | The whole mail body (Gmail read, agent-mail inbound) or the whole imported message is replaced by a "withheld" line when the scribe refuses it. The comment blaming dense health markers is stale: health is allowed through (`sanitiser.ts:1766`). | Credentials stay a fence, but redact the span (the scribe already does this for deep encodings, `sanitiser.ts:936`) and keep the rest of the body. | S3 (`imports.ts`), unassigned (`google.ts`, `agent-mail/turn.ts`) |
| 5 | `tasks/profile-tools.ts:5-14` | Every worker profile has no `get_health`, `query_health` or `get_health_baselines`, so delegated work ("go through my last year of sleep") cannot read health. The reason given (checkpoints persist, health must not be stored) predates the 1 Dec rulings and checkpoints are not on CLAUDE.md's list of where health may stay. | Needs a ruling that a worker's checkpoint counts as conversation context like carried rounds; then give workers the health reads. | unassigned, **needs ruling** |
| 6 | `memory/life-view.ts:12-24` | The standing life-model summary every run reads shows the first 40 spots (owner-said first, then store order, not importance) and 12 patterns, with no count or pointer for the rest. It also tells the model to use `search_memory`, a tool that does not exist (`read_memory`). | Show every node and the spots that fit, then "N more spots; read_memory"; or give the model the whole life model through a read. Fix the tool name. | unassigned |
| 7 | `context-composer/materials.ts:323-370`, `composer.ts:79-86,146`, `prompt.ts:196-206` | The owner's health view for the run is dropped whole when the scribe says oversize; the model is told only that it was withheld. | Page it: carry the inventory line and let `get_health` read it, never drop the block. | unassigned |
| 8 | `conversation/tool-output-store.ts:30-55`, `conversation/tool-loop.ts:19-31` | A stored tool output keeps its first 65,536 characters; the tail is "NOT retrievable". Total store 512,000. Without a store (`offload` undefined) the result is cut at 16,000 with "narrow the request". This answers the reading guide's open question: yes, it cuts real results. | Store the whole output (chunked rows or R2) and page it with `read_tool_output`; every run gets a store. | S1 (16k cut, **in flight**), unassigned (store bound) |
| 9 | `packages/contracts/src/tools/schemas/notes.ts:7` | Waldo's notes page, the standing file it rewrites each run, is capped at 2,000 characters (while `MEMORY_FILES` is off, which is production; the memory files take 40,000, `memory-files.ts:17`). The `rewrite_notes`, `write_home_card` and approval-label descriptions also say "never a reading or a number about the body". I found no code enforcing the number ban in the notes and home-card handlers (`channels/waldo-notes.ts`, `home-card.ts`), so it is prompt text that contradicts the 1 Dec memory ruling. [inference] With `MEMORY_FILES` on, the notes live in `notes.md` and the 2,000 cap no longer binds. | Retire the notes cap with the switch (memory files only); drop "never a number" from the three descriptions. | unassigned |
| 10 | `memory/claims.ts:751,1728,1953,1990-1993,909` | `numeric-health` holds: a revise op or a claim carrying a health number is skipped or held when it comes from outside content, a paraphrase or an inference; a confidence reason with a number is refused. Contradicts "memory may hold health facts, numbers included". #2377 may have removed part of it. | Keep provenance (who said it) but drop the number test; the model judges. | S3, verify against #2377 |
| 11 | `memory/semantic-recall.ts:38-41,125-182` | Any claim whose text carries a health number is never embedded (`withheld` rows), so the semantic leg cannot find "my resting HR" or a lab result. Workers AI is inside the same provider boundary as the model. | Embed it (the ban is for logs, traces and labels, not for recall); keep secrets out. | unassigned |
| 12 | `connectors/mcp-connections.ts:56-57,877` | A server's tools beyond the first 500 are dropped, a definition over 32,768 characters is dropped, and server instructions are cut at 4,096. | Store the full list and page it through `search_mcp_tools`; cut nothing. | S3 |

### Tier 2: selection, and caps that hide material

| # | file:line | What the model loses | Replacement | Lane |
|---|---|---|---|---|
| 13 | `tools/live/google.ts:129,151`, `tools/live/phone-calendar.ts:63`, `channels/owner-do.ts:4943` | A mail, calendar or availability read covers at most 5 accounts (`MAX_ACCOUNTS_PER_READ`); the rest silently never read. | Read every account in pages. | unassigned |
| 14 | `tools/live/google.ts:271-272` | Any unbroken run of 2,048+ characters in a mail subject, body or link list (a long URL, base64, minified text) becomes "[N characters of unbroken text omitted]". | Page or offset it; the cost reason is the scribe's quadratic scan, which a run-length guard inside the scribe can answer. | unassigned |
| 15 | `memory/claims.ts:62,65,136,1802,2023-2032,2132` | The constellation join reads only the newest 400 spots (`JOIN_SPOTS_MAX`), so an owner with years of memory has spots it never joins; also evidence refs capped at 10, aliases at 5, people per claim and addresses per person. | Page the join over all spots; let the model pick. | S3 |
| 16 | `connectors/google.ts:325,994` | A received mail's to and cc lists are cut at 50 recipients (the read carries `recipients_capped`; [inference] no read returns the rest). | Return all, or page. | S3 |
| 17 | `connectors/google.ts:557-560,1389-1390`, `inbox/mail.ts:14` | Mail link lists cut at 20 links and 300 characters a target; calendar listing windows capped at 250 rows and 20 windows; a mail fact's `first_lines` cut at 500. | Page or keep whole; the fact points to `get_communication`. | S3 |
| 18 | `inbox/people-seed.ts:13-14`, `inbox/calendar.ts:43`, `inbox/backfill.ts:87-91` | A contact keeps 10 emails and 10 phones; calendar fact titles cut at 1,024. | Keep whole. | S3 |
| 19 | `context-composer/*` dead selection: `recall.ts:37-39`, `materials.ts:47-49`, `skills.ts:24-29`, `skills/loader.ts:211` | Nothing live (see §1), but it is the code E5 names. | Delete with `RECALL_CONFIG`, the per-trigger tables and `loadSystemSkills`. | unassigned |
| 20 | `channels/now-frame.ts:12-22` | The now-frame shows 15 reminders then "and N more" (pointer present). | Page via `list_reminders`; low. | unassigned |
| 21 | `tools/loaded.ts:10-21` | A run can keep at most 12 tools promoted into its direct list, for 14 days. | Cost and cache backstop: keep if the cache argument holds; otherwise let the model keep what it uses. | unassigned |
| 22 | `packages/contracts/src/tools/schemas/reads.ts:46,81,103` | `get_health` reads at most 31 days, 2 days of hourly, 100 sessions per call. `query_health` covers 400 days of daily or any window as week and month aggregates. [inference] Whether the over-cap read points to the other tool or pages needs a read of `tools/live/health.ts`. | Page by cursor, or point `get_health` to `query_health`. | unassigned |
| 23 | `output/told-today.ts:28,60` | Told-today keeps 8 days and cuts one entry's text at 8,000 characters. Every run reads it. | Keep whole; the days window is a storage question for the model, not code. | unassigned |
| 24 | `skills/owner-skills.ts:12-13`, `packages/contracts/src/memory/sanitise.ts:51-139` | Owner skill bodies capped at 8,000 characters (the `skill_body` destination at 5,120); a drafted email at 10,240 (`draft_email`), a document at 51,200, an owner reply at 32,768; structured tool results denied past 1,024 array items or 256 fields at `internal_context` unless offloaded first (`dispatcher.ts:450-470`). The send limits are platform (b); the draft and skill limits are not. | Raise or page; offload before the scribe sees it (already done where a store exists). | S1 (`sanitiser.ts`), unassigned (contract table) |

### Tier 3: caps with a pointer, and cosmetic cuts

| # | file:line | What the model loses | Replacement | Lane |
|---|---|---|---|---|
| 25 | `conversation/tool-output-ledger.ts:35-36,187` | Earlier results carry across turns at most 6, summary cut at 500 characters. The shape (full for 3 turns, then opening plus ids, then a stub) is a **29 Nov ruling (B12 option 3)**, so only the numbers are open. | Keep; confirm 6 and 500 with the owner or let the model hold more. | S1 |
| 26 | `tasks/worker-loop.ts:120-139` | A resumed worker's dropped-steps note cut at 4,000 and its first output at 32,768. | Page. | S1, **in flight** |
| 27 | `channels/quests.ts:31,90`; `HEALTH_ACTIONS` (`skills/curated-owner.ts:11`, `owner-do.ts`) | A 13th open quest is refused; the health-protocols skill is hidden while the switch is off. | Remove. | S3, **in flight** |
| 28 | `tools/dispatcher.ts:232,1068-1078` | A tool error text over 2,000 characters is stored and paged; without a store it is cut. | Same store fix as item 8. | S1 |
| 29 | `hooks/receipt-line.ts:9,74,88` | The receipt line names at most 5 items, 200 characters a target. | Name them all; low. | unassigned |
| 30 | `tasks/brain.ts:108,535`, `conversation/subagent.ts:19`, `onboarding/health-intake.ts:16,75`, `channels/standing-grants.ts:41`, `memory/worker-brief.ts:12-16` | A worker stores 16 outputs; 2 background-task progress notes; 5 subagent spawns a turn; 60 health-intake proposals; 10 standing grants per class; 20 named ids in a worker brief. Mostly loop backstops (c); the grant, intake and brief numbers are (e). | Keep the backstops; delete the grant, intake and brief caps. | unassigned |
| 31 | `llm/provider.ts:1880-1909`, `prompt/fit-prompt.ts:14-49` | When the request overflows, the provider compacts the largest tool output to 4,000 characters (stored and pageable), and a non-loop job prompt is cut in the middle (`cutMiddle`) at half the window. Window-driven, not a judgment, but `jobPromptChars` is half the window by choice. | Fit to the whole window; page job data before it is built. | unassigned |
| 32 | `channels/health-context.ts:140`, `channels/health-memory.ts:41`, `onboarding/lookup.ts:94`, `onboarding/findings.ts:27,144`, `conversation/inward-receipts.ts:14`, `memory/claims.ts:62` | Small cosmetic cuts (weighted minutes, named items, page text, receipt values at 200). | Leave or drop with the next edit; not worth a lane. | unassigned |

Top 15 by effect on the agent's thinking, with owners, is §9.

## 3. Needs a ruling before anything moves

| Item | Why it is not clean | Source |
|---|---|---|
| ~~Egress split for workers after outside text~~ | **Removed by owner ruling, 2 Dec.** A worker that read outside text keeps the web; egress is refused only for the model's malicious-intent flag, credentials and canaries, and the dispatcher's per-call checks. The guard header no longer names it as a fence. | `tasks/profiles.ts` `jobTools`, `tasks/tools.ts` `steer_task` |
| Diagnosis is not on the closed list | The base prompt says "never diagnose" (`prompt` line 81, lens 10); only dosing has a code fence (`DOSE_WITHHELD_REPLY`). Prompt guidance only, no code; keep as guidance or add the ruling. | `async-tools-off-harness.txt:81` |
| Forget barrier `reads` mode | Forget carries out the owner's own request, so keep it. But production runs `WALDO_FORGET_BARRIER=off`, which is reads mode: a whole result is withheld if it mentions a held topic (`forget-barrier.ts:9,20,112-119`). Staging runs items mode. Make `reads` the (e) item and retire it with the old path. | `wrangler.jsonc` |
| Health in worker checkpoints | Item 5 above. | CLAUDE.md "Health" |
| Tainted-write card rule | `taintedCallNeedsOwnerApproval` cards any write in a run that read outside text (`hooks/registry.ts:579`), while the 29 Nov ruling says only a stranger's content taints and CLAUDE.md lists the model's flag. `actsOnOutside` is flag-only, but the tool record comment (`records.ts:67`) still says every such turn goes to the card. S3's MCP card rule is the sibling. | `REBUILD_RULINGS_2026-11-29.md:206-212` |

## 4. Class (a): fences, grouped by mechanism (match counts approximate)

All of these stay. Mark each with a `fence: <which>` comment so the baseline stops counting them (§8).

| Mechanism | Files | ~ matches |
|---|---|---|
| Credentials, secrets, canaries, deep-encoding drops (the scribe), schema checks | `scribe/sanitiser.ts`, `tools/dispatcher.ts:1045-1053`, `hooks/registry.ts:1146` | 34 |
| Owner erase (forget): barrier, held topics, retry while a forget finishes | `context-composer/forget-barrier.ts`, `channels/nightly-backlog.ts` (26 matches, one mechanism: a turn a forget holds is retried), `memory/held-rows.ts`, `forget-guard.ts`, `selective-forget.ts`, `memory-pass.ts`, `memory-sources.ts`, `claims.ts` holds, `channels/owner-files-purge.ts`, forget branches in `owner-turn.ts:547,680-683` | 65 |
| Medication dosing and crisis line | `channels/owner-turn.ts:34,737-758`, `conversation/tool-loop.ts:189` (reply fence) | 5 |
| Cards, task scope, run machinery | `tasks/jobs.ts`, `tasks/machine.ts`, `channels/task-source-scope.ts:185` (the owner's "only the text I pasted"), `memory/imports.ts` (the secret check itself; the whole-message drop is item 4) | 9 |
| Composer admission and storage bounds | `context-composer/admission.ts`, `sqlite.ts`, `source-sanitisation.ts`: go with the composer (item 19) | 11 |

## 5. Class (b): platform and API limits

| Mechanism | Files |
|---|---|
| WhatsApp (3 reply buttons, 20/24-character titles, 10 list rows, 1,024/4,096 bodies, 256-character ids) | `channels/whatsapp-api.ts` (13), `whatsapp-context.ts` |
| iMessage, Telegram, Expo push (100 tickets, 10 targets) | `channels/imessage/*`, `telegram-*`, `expo-push.ts` |
| app.v1 and console page sizes, `APP_*_MAX_V1`, 8 KB request bodies | `channels/app-*.ts`, `console-*.ts`, `dashboard-*.ts`, `output/*`, `tasks/task-cards.ts`, `tools/why-trail.ts` |
| Card shapes and older-app fallbacks (the "withheld" in `approvals.ts` and `app-api.ts` means a card kind the reading build predates) | `channels/approvals.ts` (14), `app-api.ts` |
| Wire and RFC bounds (subject 998, from 320, MIME 1 MB, attachments, SMTP) | `channels/agent-mail/*`, `ingress/*`, `inbox/mail.ts:14` (subject and from only), `connectors/google-push.ts` |
| Device protocol, provider webhooks | `devices/contract.ts`, `health/providers/*` |
| Score display bounds | `health/scores/*`, `health/producer.ts` |
| Send and artifact limits | `contracts/.../sanitise.ts` `send_message` 4,096, `workspace-render.ts` 32,000 bytes, tool descriptions capped at 1,024 characters (`tools/loader.ts:8`) |

## 6. Class (c): loop and cost backstops (keep)

`TURN_TIME_BUDGET_MS = 120_000`, `ALARM_TURN_BUDGET_MS = 14 min` (`llm/time-budget.ts`), `TASK_MAX_ROUNDS = 200`, `SELF_LOOPS_PER_DAY = 48` (`channels/loops.ts:25`), `OUTSIDE_REMINDERS_PER_DAY = 48`, `NIGHTLY_DAILY_CALLS = 30`, `TASK_STARTS_PER_HOUR = 30`, `TASK_STEERS_PER_HOUR = 12`, `BREAKER_RUNS_PER_HOUR = 60`, `WATCHDOG_JUDGMENTS_PER_HOUR = 6`, `NUDGES_MAX = 2`, `MIN_TIMER_MS = 5 min`, `MAX_CONCURRENT_READS = 4`, `MAX_ROUNDS` in the memory jobs, scheduler `MAX_DUE_PER_ALARM`, open-signup limits, the spend stop. `UNASKED_PUSHES_PER_HOUR = 30` (`expo-push.ts:47`) is a backstop on speaking; the ruling says no daily caps on reach-out, so confirm it is a cost guard and not a policy. `HISTORY_TOKENS = 120_000`, `keepLatest 3` and `clearAtChars` (context clearing, with `read_tool_output` as the way back) follow Anthropic's tool-result clearing and are ruled.

## 7. Class (d): privacy for logs, traces, R2 (keep)

`observability/trace-health-scrub.ts` (15), `trace-privacy.ts` (5), `otlp-turns.ts` (3): the "health withheld from diagnostics" marker in traces. `channels/harness.ts:83` log detail cut at 200; run-summary cuts in `owner-turn.ts:729-732` (codes and ids only); `HEALTH_SPAN_MARKER` in `whatsapp-context.ts:26`. None reach the model. `owner-turn.ts:585-595` logs the composer's oversize drop as a code, which is the log half of item 7.

## 8. Switches (`packages/runtime/wrangler.jsonc`)

130 string keys per environment (switches, knobs, ids and URLs; production `vars`, staging `env.staging.vars`). Production is the older router (`WALDO_MODEL_PROVIDER=openai`, almost every behaviour switch `0`); staging is the one loop with every behaviour switch `1`. By the 26 Nov ruling staging runs as production, so whether the top-level block is still a deploy target decides what can be deleted today.

**On in both environments (delete the switch, make it the code): 3.**
`MEDICATIONS` (1/1), `WALDO_TOOL_LOADER=harness` (both), `WAKE_MODEL_LOOK=plans` (both; `tasks/loop-run.ts:16` says `plans` and `chat` run on the chat model, so it selects nothing).
Constants identical in both that are not switches: `WALDO_HISTORY_BUDGET_TOKENS`, `WALDO_STEPPED_WINDOW_TARGET`, `WALDO_TOOL_RESULTS_KEEP_LATEST`, `WALDO_WHATS_NEW_CHARS`, `WAKE_BRIEF_FRESH_MIN=180`, `WHATSAPP_QUIET_MS`, `PHONE_SMS_*`. Move them into code.

**Off in both: 3.** `CONSOLE_GOOGLE_SIGNIN` (waiting on the owner's allowlist), `UNDO_SEND_HOLD_MS` (a ruling), `HEALTH_WEAR_HRV` (new in the 2 Dec back-merges). Not deletable without their owners' go: the first gates sign-in, the third a health source.

**On in staging, off in production: 88** (87 at `e5d943da7`, plus `HEALTH_WEAR_ALL_DAY`, added by the back-merge of #2226 at `fb36977fa`; a health source, so it gates what Waldo reads, unassigned). Deletable when production flips to staging's value (the cutover) or when the top-level block is retired. Do not merge this list with the one above. They are two deletions with two different conditions.

Of those 87, the ones that **still gate whether Waldo thinks, sees, reads or learns** (rather than when or where it speaks), with owner:

| Switch | Gates | Lane |
|---|---|---|
| `MEMORY_FILES` | memory files and the standing notes in every run (off in production: notes capped at 2,000, item 9) | S3 / unassigned |
| `WALDO_COMPACTION`, `WALDO_COMPACTION_WAKE` | compaction of long history (off in production: no summary view) | S1 |
| `MEMORY_SEMANTIC_RECALL`, `MEMORY_VALIDITY`, `PEOPLE_MAP`, `WALDO_RECALL_CHAIN` | recall leg, history of what used to be true, people claims, chained recall rows | S3 / unassigned |
| `MEMORY_OUTCOME_LEARNING`, `MEMORY_NIGHTLY_SOURCE_UPDATES`, `MEMORY_BODY_PATTERNS` | learning from outcomes, nightly source reads, body patterns | S3 |
| `HEALTH_INVENTORY`, `HEALTH_PARTIAL_CONTEXT`, `HEALTH_COACHING`, `HEALTH_USUAL`, `HEALTH_DAY_LOAD`, `HEALTH_ACTIONS` | what health the run is told exists; the health-protocols skill (`HEALTH_ACTIONS`, S3, in flight) | unassigned / S3 |
| `WALDO_FILE_TOOLS`, `DRIVE_READS`, `MCP_READ_INTENTS`, `BROWSER_FORM_SUBMIT` | workspace, Drive, MCP reads and browser form steps | unassigned / S3 (connectors) |
| `DEVICE_SIGNALS`, `DEVICE_CALENDAR`, `PHONE_CONTEXT`, `SCREEN_TIME`, `CALENDAR_COVERAGE`, `CALENDAR_PLAN`, `WALDO_DAY_STATE`, `MAIL_SOURCE_FOLLOWUPS`, `WHY_TRAIL` | phone, calendar and mail facts and tools | unassigned |
| `WAKE_BRIEF`, `WORKOUT_WAKE`, `ARRIVAL_LOOK`, `NEXT_DUE_ALARM` | whether a fact wakes a run (the "woke" and "just finished" freshness windows are code thresholds on what counts as a fact; `WAKE_BRIEF_FRESH_MIN=180`) | unassigned |
| `WALDO_STRONG_ROLES`, `WALDO_THINKING_REPLAY`, `WALDO_TASK_STEER`, `WALDO_TASK_ASK`, `WALDO_TASK_NOTES`, `WALDO_WATCHDOG`, `WALDO_ONE_TIMELINE`, `WALDO_JOB_OUTCOME_ROWS` | which model runs a job, thinking replay, task steering and asks, one timeline | S1 |
| `WALDO_FORGET_BARRIER` | items versus reads mode (§3) | unassigned |
| `OWNER_LOOKUP`, `ONBOARDING_LOOKUP` | looking the owner up on the web, with the owner's yes (consent fence, but still a switch) | unassigned |

The rest of the 87 (`APP_*`, `WHATSAPP_*`, `IMESSAGE_*`, `AGENT_MAIL_*`, `PROACTIVE_BOTH_DEFAULT`, `REENGAGE_PROACTIVE`, `UNDOABLE_INWARD`, `AUTONOMOUS_BY_DEFAULT`, `WALDO_STREAM_REPLIES`, `FREE_WINDOW_OFFERS`, `EVENT_PUSH`, `APPROVE_IN_CHAT`, `OWNER_SURFACE_DEFAULT`) change where or when Waldo speaks, or a surface; they follow the same delete-at-cutover rule and need no ruling.

## 9. Top 15, ranked, with owners

1. `permissions.ts`: three tools in no ACL (`update_todo`, `list_responsibilities`, `close_responsibility`). **Corrected: the whole responsibility domain is unwired; left for HEY-409.**
2. `owner-turn.ts:120,813-837`: earlier results, receipts and now-frame dropped over 32 KB or when altered. S1, in flight.
3. `tools/eligibility.ts` plus `owner-turn.ts:617`: tools hidden by connection state. S1 and unassigned.
4. Whole-body credential drops: `tools/live/google.ts`, `agent-mail/turn.ts`, `memory/imports.ts`. S3 and unassigned.
5. `tasks/profile-tools.ts`: workers have no health read. Unassigned, needs a ruling.
6. `memory/life-view.ts:12-24`: life-model summary cut at 40 spots and 12 patterns, no pointer, wrong tool name. Unassigned.
7. Composer health view dropped whole on oversize (`materials.ts:367`). Unassigned.
8. Tool-output store: tail "NOT retrievable" over 65,536; 16k cut with no store. S1 (16k, in flight) and unassigned (store).
9. Notes page capped at 2,000 characters; "never a number" text in notes, home-card and approval descriptions. Unassigned.
10. `memory/claims.ts` `numeric-health` holds. S3, verify against #2377.
11. Semantic recall never embeds health text. Unassigned.
12. `mcp-connections.ts:56-57`: 500 tools, 32 KB definitions, 4 KB instructions. S3.
13. 5-account cap on mail, calendar and availability reads. Unassigned.
14. Unbroken-run omission (2,048) in mail text. Unassigned.
15. Constellation join reads only 400 spots (`JOIN_SPOTS_MAX`), plus the other claim caps. S3.

Close behind: connector recipient and link caps (S3), `get_health` 31-day cap pointer, forget `reads` mode, the dead ContextComposer selection (delete), told-today 8,000-character cut, draft email 10,240.

## 10. Prompt and tool descriptions

Snapshots `async-tools-off-harness.txt` (103 lines) and `messaging-behavior.test.ts.snap`, read in full, plus every tool `description` and `.describe()` string under `packages/contracts/src/tools/schemas/*` and `runtime/src/tools/live/*`.

The base prompt is clean of code-side cages: every "never" or "only if" line is on the fence list or a truthfulness rule (credentials, cards, dosing, crisis line, no invented health, the owner's own settings). Lines that cage judgment but are not on the list, all prompt text with no code behind them:

- `async-tools-off-harness.txt:39,85`: "Otherwise it waits for the next Brief, or you stay silent" and "when it changes nothing, it waits for the Brief or goes unsaid." A default toward silence; the ruling says the model judges when to speak. Reword as a consideration, not a rule.
- `:81` and lens 10: "never diagnose, read a diagnosis or risk verdict out of their data." Not on the closed list (§3).
- `:87`: "A raw reading belongs in chat... never in a notification." A where-to-speak rule the owner did not set. Keep only if it is a lock-screen privacy choice the owner can change.
- `:74`: "their tools are left out of the turn" for unconnected Google features. True only because of item 3; goes with it.
- `contracts/.../notes.ts:13`, `home-card.ts:6`, `approvals.ts:37`: "never a reading or a number about the body" (item 9).
- `mcp.ts:218` (`call_mcp_tool`): every MCP call raises a card, with two exceptions. A card rule beyond the closed list; S3's MCP card rule.
- `show_chart` 2 a turn (`show-chart.ts:9`), `send_progress_note` 6 a turn, `attach_file` 10: output caps with no stated reason; (c) or (b), low.

Run kinds (day cards, update cards, run context) in `prompt/day-cards.ts`, `update-cards.ts`, `run-context.ts` carry no restriction beyond "do not repeat an update word for word" and the told-today wording.

## 11. Already known, confirmed at `e5d943da7`

- **S1, in flight:** the 32 KB outside-result drop (`owner-turn.ts:120`), the 16k tool-output cut (`tool-loop.ts:19`), `NOTE_MAX` and `TOOL_OUTPUT_MAX` (`worker-loop.ts:120-121`).
- **S3, in flight:** `QUESTS_OPEN_MAX = 12` (`quests.ts:31`), `HEALTH_ACTIONS` (`curated-owner.ts:11`).

## 12. Follow-ups (not done here)

- Regenerate `guard-context-restrictions.baseline.json` with `--write` (23 counts sit below the record) and add `fence:` comments to the (a) sites in §4, so the baseline lists only real (e) items. That edits a guard file, so it is a separate PR.
- Delete the dead composer selection and the legacy trigger tables with #2381.
- Items 1, 3, 6, 9 and 14 are small and independent; each could be one unassigned PR once the owner assigns lanes.
