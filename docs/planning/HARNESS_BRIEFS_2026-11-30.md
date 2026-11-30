# Harness briefs B10 to B15

Drafted 30 Nov 2026 from `origin/claude/rebuild-integration` at `03827e478`. Every line number below is as of that SHA. Lane B is still removing `ONE_LOOP` and finishing day cards, so the numbers will shift. Find each region by the symbol or anchor string named next to it, not by the number.

These are hand-off briefs. Each one is meant for a fresh session that has none of this conversation. Read section 0, then your own brief. Sections 1 and 8 cover all six.

---

## 0. Read first (every brief)

### Preconditions. Do not start a hot-file change until both hold.

1. B has removed the switch. Check for code that reads it, not for comments, since `// ONE_LOOP:` comments may stay:
   - `git grep -nE "env\.ONE_LOOP|ONE_LOOP ===|'ONE_LOOP'|oneLoop" origin/claude/rebuild-integration -- packages/runtime/src` returns nothing (32 hits at 03827e478);
   - `ONE_LOOP` is gone from `packages/runtime/wrangler.jsonc`.
2. Lane B's day-card work has merged into `claude/rebuild-integration`. Check `docs/planning/REBUILD_CHECKLIST_2026-11-29.md` and the git log.

Leaf-only work (new modules, tests, adapters that are not hot files) may start before then.

### Read before coding

- `CLAUDE.md`.
- `.claude/rules/posture.md`, `mental-model.md` and `security-checklist.md`.
- `docs/planning/REBUILD_RULINGS_2026-11-29.md`, especially the Principle section, decisions 3 and 4, "What a run sees and the cache", "The Claude Code pattern" and "Cleanup now".
- `docs/planning/REBUILD_CHECKLIST_2026-11-29.md`, items B10 to B18 and B33 to B34.

### Hot files and the single-writer rule

- The hot files are:
  - `packages/runtime/src/channels/owner-do.ts` (7,067 lines)
  - `channels/owner-turn.ts` (1,558)
  - `channels/approvals.ts` (2,706)
  - `llm/provider.ts` (1,981)
- `scripts/guards/guard-hot-file-sizes.mjs` is shrink-only. A hot file may never grow past its recorded count, and the recorded count may never go up.
- Put new types and logic in new leaf modules. Keep every hot-file hunk at zero or fewer net lines.
- Only one account edits a given hot-file region at a time. The order is set in section 1. If you need a change in a region you do not own, send the owner of that region the exact lines. Do not edit them yourself.

### Fences that hold in every brief

- **Data in logs and fixtures:**
  - No raw health values or credentials in logs, traces, fixtures, event payloads or test data. Use synthetic values.
  - Synced wearable readings are read live from the health plane. They are never copied into DO SQLite, memory or history.
- **Judgment stays with the model:**
  - Code makes no judgment call: no regex, keyword or threshold rules for tone, intent, relevance or what to remember.
  - Code may reject deterministically only for auth, secrets, canaries, owner checks, egress, schema validation, medication dosing, cost and loop backstops, and the owner's own settings.
- **Effects:**
  - Intent before I/O.
  - Never do external I/O inside the owning SQLite transaction.
  - One retry owner: the provider's attempt plan.
- **Contracts and migrations:**
  - Released contracts and app.v1 are additive only.
  - Supabase and DO migrations add only. Drop no table, column or KV key before the clean week.
  - Every new store joins every forget and erase path.
- **Gates:**
  - Never use `--no-verify`.
  - Never weaken a guard to make a change fit.
  - Never self-merge B15.

### Operational notes (learned the hard way)

- Use `git -C <absolute path>` for every git command. Never run `git add -A`; add named paths only.
- Run `ls` before you write a test file. Write has replaced existing tests before. Expect `A`, not `M`, in `git status` for a new file.
- Typecheck with `npx -y pnpm@10.34.4 -r typecheck`, not a plain `tsc -p .`.
- Do not edit or merge in a worktree while its background `verify` runs. Commit, run the check, then wait.
- Copy SHAs from `git rev-parse`; never retype them.

### Done for every brief

- `git diff --check` is clean.
- `npx -y pnpm@10.34.4 verify:guards` passes.
- `npx -y pnpm@10.34.4 verify` passes at the exact SHA you report.
- Record PASS, FAIL, NOT RUN and UNAVAILABLE separately.
- Classify any test failure as in-branch, introduced, pre-existing or flaky, per posture.md.

### Always needs the owner

- Staging or production deploys.
- Applying migrations.
- Wrangler or switch changes taking effect.
- Merges to `beta-mvp` or `main`.
- Deleting user data.

A brief may write a wrangler change. It takes effect only on an approved deploy, and the change must be called out in the commit and the PR.

---

## 1. Dependencies, order and account split

### Dependencies

- **B11 (RunSpec) goes first.** It changes the seam the other five edit: `OwnerResponder.prompt` and the run state held in `owner-turn.ts`. B13, B12, B14 and B15 all read budgets, model, effort or tools from it.
- **B13 (ceilings, compaction) comes before B12.** B12 puts tool rounds into history, and those rounds need the enforced history ceiling and a compactor that keeps each tool call with its result.
- **B12 (tool results across turns) comes before any cross-turn work in B14.** B14's in-turn work does not depend on it.
- **B15 (one catalogue) needs B11** for RunSpec.tools. It also needs B33 (recipient binding) and B34 (health consent through `use_tool`) checked first, and an independent security review before the catalogue widens. B15 lands last among the hot-file changes.
- **B10 (behaviour prompt) touches prompt text only** and can run in parallel. It must not edit `messagingSystemPrompt`, `surfacePresentationPrompt`, `harnessTools`, `TOOL_SEARCH_LINE` or `HARNESS_TOOLS_LINE` in `messaging-behavior.ts`. B11 and B15 own those.

### Recommended landing order

| Phase | Hot-file work (one account at a time per region) | Leaf work running in parallel |
|---|---|---|
| 0 | B finishes (ONE_LOOP removal, day cards). | B15 authority table and per-call tests on current code (Ark). B12 contract, side table and adapter rendering (Ansh). B14 adapter checks and docs verification (Ansh). B10 text (EcoFresh). |
| 1 | **B11** (Ark): `OwnerResponder.prompt` and its callers, and the closure state in owner-turn. | Same as phase 0. |
| 2 | **B13** (Ansh): owner-do compaction region; owner-turn `complete()` ceiling block and `runToolLoop` options. | B15 security review (EcoFresh, read-only). |
| 3 | **B12** wiring (Ansh): owner-turn tool-ledger regions and the history render. | — |
| 4 | **B14** wiring (Ansh): owner-turn effort selection in `renderRequest`, and RunSpec effort per kind. | — |
| 5 | **B15** widening (Ark), only after the review passes, B33 and B34 are done, and the owner approves. | — |
| any | **B10** (EcoFresh): `prompt/**` text only. | — |

### Account split

- **Ark:** B11, then B15. Both are plumbing for the run's seam. Running them in sequence keeps one writer on the owner-turn handler and prompt regions.
- **Ansh:** B13, then B12, then B14. This is one chain over context, history and the provider. Running it in sequence avoids conflicts inside it.
- **EcoFresh:**
  - B10, which is prompt-only. B may take it instead if B finishes early.
  - The independent B15 security review. EcoFresh writes none of B15, so its review counts as independent.

### Hot-file region map

Each region has one owner and lands in the order given. Anchors are symbols or strings; line numbers are as of 03827e478.

| File | Region (anchor) | Lines | Owner | Phase |
|---|---|---|---|---|
| owner-turn.ts | `createOwnerResponder` job-state `let`s (`backgroundCurrent` … `planningRun`) | 284–300 | B11 | 1 |
| owner-turn.ts | `async prompt(id, conversationRef, …)` through its `finally` reset | 1418–1475 | B11 | 1 |
| owner-turn.ts | `converse = async (…)`: the signature only | 1173–1177 | B11 | 1 |
| owner-do.ts | `responder.prompt(` call sites: `ledgerJob`, reminder check-back, standing order, health card `decide`, loop `run:` | 5880–5890, 6005–6015, 6060–6070, 6380–6390, 6470–6485 | B11 | 1 |
| owner-do.ts | `asOwnerJob` responder construction (`promotedTools`, `oneLoop:`) | 5747–5753 | B11 reads it; B15 edits it | 5 |
| owner-turn.ts | `fitPromptToBudget(jobText, …)` inside `prompt()` | 1425–1427 | B11 moves the call into `run-spec.ts`; after that B13 edits it there, a leaf | 1, 2 |
| owner-turn.ts | `complete()` → `renderRequest`: effort, `messages: userMessages…`, and the `ceiling` / `shape` block | 485–535 | B13 (ceiling), then B12 (history render of `prior_rounds`), then B14 (effort) | 2, 3, 4 |
| owner-turn.ts | `runToolLoop({` options: `clearToLatest`, `resultRoomBytes`, `keepMenuToClose` | 820–840 | B13 | 2 |
| owner-turn.ts | `turnStep` → `const added = steered + …` steer fold | 845–851 | B14 | 4 |
| owner-do.ts | compaction: `compactApp`, `compactTimeline`, `askCompaction`, `compactDue`, and the two `compactTimeline('telegram'/'whatsapp')` gates | 1283–1287, 2650–2725, 2805–2808 | B13 | 2 |
| owner-do.ts | `chatsOnTimeline()` | 1608–1610 | B13 | 2 |
| owner-turn.ts | `recentToolResults`, `earlierOwnerResults`, `pendingToolOutputs` | 343–366 | B12 | 3 |
| owner-turn.ts | `gather()` → `earlier` in `turnStep` | 880–895 | B12 | 3 |
| owner-turn.ts | `onTool:` → `pendingToolOutputs.push` | 1025–1035 | B12 | 3 |
| owner-turn.ts | ledger flush at persist (`pendingToolOutputs.splice(0)`) | 1240–1256 | B12 | 3 |
| owner-turn.ts | `path.complete` eligibility (`fullReach`, `offered`, `eligibleHandlers(handlers.filter(`) | 663–700 | B15 | 5 |
| owner-turn.ts | `const listed = toolNames ?? …OUTSIDE_TEXT_JOB_TOOLS` | 1456 | B11 (moves it into RunSpec), then B15 | 1, 5 |
| owner-do.ts | loop `run:` tool list `[...loopRunTools(…), 'start_task', …]` | 6480 | B11 (moves it into RunSpec), then B15 | 1, 5 |
| provider.ts | tool-turn sanitise and compaction (`COMPACT_HEAD`, `24_000 -`) | 1800–1950 | B12 only if needed | 3 |
| approvals.ts | none planned | — | — | — |
| messaging-behavior.ts (not hot, shared) | text constants (`IDENTITY*`, `VOICE*`, `TASKS`, `EXAMPLES*`, `DOING`, `HEALTH*`, `REMEMBERING`, `WALDO_LENS` untouched) | 1–225 | B10 | any |
| messaging-behavior.ts (not hot, shared) | `messagingSystemPrompt`, `surfacePresentationPrompt`, `harnessTools`, `TOOL_SEARCH_LINE`, `HARNESS_TOOLS_LINE` | 226–285 | B11, then B15 | 1, 5 |
| messaging-behavior.ts (not hot, shared) | `OWNER_TEXT_LEAD`, `OWNER_SKILL_PROCEDURES_LEAD`, `OWNER_SKILL_SAFEGUARDS` | 330–349 | frozen until B11's `system_owner_from` lands; then B11 | 1 |

If a brief finds it needs a region not in this table, it stops. It sends the owner of the nearest region the exact hunk, or waits for that owner's phase to end and then rebases.

Before the first merge of each phase, run `git merge-tree` against every ready branch from the other account.

---

## 2. B11 — RunSpec: one frozen spec per run

### Problem

A run's settings reach the responder as 16 positional arguments (`owner-turn-envelope.ts:75-78`). They are then held in about 14 mutable closure variables, which a `finally` resets (`owner-turn.ts:1418-1475`). Nothing states once, frozen, what a run is: its kind, base, tools, budgets, model and effort. That makes the cached prefix and per-run authority hard to reason about and hard to test.

**Evidence:**

- `OwnerResponder.prompt(id, conversationRef, said, time, surface?, toolNames?, current?, decision?, turnContext?, sourceTaint?, ownerModel?, attachments?, directTools?, waldoFirst?, lateOwner?, holdChanges?)` is declared at `channels/owner-turn-envelope.ts:75-78`.
- It is implemented at `channels/owner-turn.ts:1418`. The implementation stores what it is given in about 14 `let`s on the responder closure: `backgroundSourceTaint`, `markFollowsReads`, `backgroundOwnerModel`, `planningRun`, `backgroundCurrent`, `transientDecision`, `promptContext`, `pending`, `waldoFirstRun`, `changesHeld`, `leanRun`, `backgroundDirect`, `activeOwnerTurn` and others.
- It resets them all in one `finally` at `owner-turn.ts:1474`.
- `createOwnerResponder` takes 22 positional parameters (`owner-turn.ts:250-283`). Tests reach in by index, for example `args[21] = …` in `test/prompt-prefix-stability.test.ts`.
- Callers pass `undefined` placeholders by position. One example is `owner-do.ts:6013`: `responder.prompt(trace, owner, …, time, OUTSIDE_TEXT_JOB_TOOLS, undefined, undefined, undefined, 'external')`.
- `telegram-turn.ts:55` re-declares the whole list through `Parameters<typeof core.prompt>[n]`.

**Measured facts about the cache:**

- Same-kind runs for one owner already send byte-identical tools and system text on both providers. `test/prompt-prefix-stability.test.ts` checks this for two wakes and for two owner chat turns on staging switches.
- The Anthropic system marker already sits before the per-owner text when one-loop is on:
  - `llm/anthropic.ts:259-262` splits at `indexOf('\n\n' + OWNER_TEXT_LEAD)`.
  - `prompt/turn-prompt.ts:62` inserts `OWNER_TEXT_LEAD` when `ownerSplit`.
  - `test/one-loop-cache-marker.test.ts` covers it, and checklist B17 is ticked. The prefix guard is in PR #2267, still open.
- Two things in that split are weak:
  1. It is found by searching for a sentinel string.
  2. The shared head itself depends on the run's tool names and surface. `messagingSystemPrompt(turnHandlers.map(h => h.name), surfacePresentation, {...})` is called at `owner-turn.ts:935-939`.
- The function list also differs between owners. Under ONE_LOOP, the direct tool list is `[...(appBound ? PHONE_TOOLS : []), ...HEALTH_READ_TOOLS]` (`owner-do.ts:5751`). Tools come before the system prompt in the cache order, so an app-bound owner and a non-app owner share no cached prefix. [inference from the cache order; not measured]
- The "98.6% shared, diverging at the owner-identity line" figure appears only in the rulings doc. No test measures it.
- Production runs OpenAI (`wrangler.jsonc:91`, `WALDO_MODEL_PROVIDER: "openai"`) with `cache_key: waldo:${ownerId}` (`owner-turn.ts:333`). Sharing a prefix across owners therefore helps Anthropic only. [inference: OpenAI's prompt cache is keyed partly by `prompt_cache_key`, so per-owner keys keep owners apart; not verified]

### Industry pattern

[known, not re-fetched]

- **Claude Agent SDK:**
  - A query takes one options object: system prompt, allowed and disallowed tools, model, max turns, permission mode, `canUseTool` and hooks.
  - It is built once per query and is not mutated while the query runs.
- **Claude Code:**
  - Builds each request as tools, then the system prompt, then messages.
  - The system prompt is static per session.
  - Volatile facts (date, git status) ride in user-turn context, not the system prompt.
- **Anthropic prompt caching:**
  - The cache prefix order is tools, then system, then messages.
  - A request allows up to four `cache_control` breakpoints.
  - The lifetime is 5 minutes by default, or 1 hour on request.
  - Any byte change before a breakpoint misses the cache.

### Target contract

- **New leaf module:** `packages/runtime/src/conversation/run-spec.ts`. It is not a hot file.
- **Persistence:** the spec is not persisted, so there is no migration.
- **Interface:** `OwnerResponder.prompt` is a runtime-internal interface (`owner-turn-envelope.ts`), not a `packages/contracts` export. Confirm with `git grep -n "OwnerResponder" -- packages/contracts ../waldo-app`. If nothing outside the runtime imports it, replace the signature outright.

```ts
export type RunKind = 'loop' | 'reminder_outside' | 'standing_order' | 'health_card_decision' | 'ledger_job' | 'late_owner' | 'decision';
export type RunSpec = Readonly<{
  kind: RunKind;
  id: string;                                  // trace
  owner: Readonly<{ conversationRef: string; surface: string }>;
  input: Readonly<{ said: string; context?: string; attachments?: readonly LLMAttachment[] }>;
  // Shared head and per-owner text are separate fields, so the adapter places the marker structurally.
  base: Readonly<{ shared: string; ownerText: string }>;
  tools: Readonly<{ names: readonly ToolName[] | 'catalogue'; direct: readonly ToolName[]; holdChanges: boolean }>;
  authority: Readonly<{ taint: 'clean' | 'external' | 'as_read'; current?: () => Promise<void>; lateOwner?: LateOwnerMessage }>;
  budgets: Readonly<{ deadlineMs: number; rounds: number; inputChars: number }>;   // B13 adds ceilings here
  model: Readonly<{ role: 'chat' | 'plans' | 'decides' | 'auxiliary'; effort?: ReasoningEffort }>; // B14 fills effort
  decision?: Readonly<{ name: string; schema: Record<string, unknown> }>;
  waldoFirst: boolean;
}>;
export const runSpec = (fields: RunSpec): RunSpec => deepFreeze(fields);
```

- `prompt(spec: RunSpec, time: TurnTimer): Promise<string>` replaces the 16-argument form.
- The closure `let`s go. Every reader reads `spec`, passed down explicitly, or a per-run object created in `prompt` and dropped at return.
- The `finally` reset at line 1474 disappears with them.
- `telegram-turn.ts:55` forwards `spec`.
- **Fitting the input moves out.** `fitPromptToBudget(jobText, …)` (`owner-turn.ts:1425-1427`) moves into `run-spec.ts`, which fits `input.said` from `budgets.inputChars` when it builds the spec. Behaviour stays the same in B11. B13 then exempts loop runs from it there, without touching the hot file.
- **Cache split (additive change to `packages/contracts/src/adapters/llm.ts`):** add an optional `system_owner_from?: number` to `LLMRequest`, the offset where per-owner text starts.
  - `anthropic.ts systemPrompt()` uses that offset when it is present.
  - Without the offset, it keeps the sentinel `indexOf` fallback until B10 and B15 no longer need the sentinel.
  - Then delete the fallback, in the same PR that last depends on it.
- **Trace:** log a `run_spec_digest` (hash of kind, base.shared, tools and model) per run. It holds no text, so it can carry no health or credentials. B18, the per-kind cache hit rate, reads it.
- **Out of scope:** `createOwnerResponder`'s 22 parameters. Record that as a follow-up. Do not widen B11.

### Fences

- Every per-call authority check stays where it is: dispatcher, hooks, `assertCurrent` and `assertFresh`. RunSpec carries only what decides those checks; it decides nothing itself.
- No tool list may widen in this change. `OUTSIDE_TEXT_JOB_TOOLS` stays the default for a run over outside text with no tools named (line 1456). B15 owns widening.
- `holdChanges` (the `confirm_first` standing order) and `lateOwner` keep their exact semantics.

### Files

- **Leaf:**
  - `conversation/run-spec.ts` (new)
  - `channels/owner-turn-envelope.ts`
  - `channels/telegram-turn.ts`
  - `tasks/one-loop.ts` (`runJob` builds the spec; the `run:` dep takes it)
  - `llm/anthropic.ts` (`systemPrompt`)
  - `packages/contracts/src/adapters/llm.ts` (additive field)
- **Hot:** the B11 rows in the section 1 map. The net line change must be at most zero in owner-turn.ts and owner-do.ts. Moving the spec out should shrink both.
- **Tests:** about 50 test calls to `.prompt(` across 35 files. List them with `git grep -c "\.prompt(" -- packages/runtime/test`. Rewrite them to build a spec; do not keep a positional shim.

### Tests (failing first)

1. `test/run-spec.test.ts` (new):
   - The spec is frozen: mutation throws.
   - Two specs that differ only in `input` give the same `run_spec_digest`.
2. A two-owner prefix test that goes through the real `OwnerDO`, not synthetic strings:
   - Two DO names, the same kind, the same app binding.
   - Assert on the Anthropic wire that `tools` and every system block up to the marker are byte-equal.
   - Assert that the per-owner block differs.
   - This replaces the unmeasured 98.6% with a test.
3. Trace assertion for a loop run. It gets:
   - `role` `plans` (the `loopRunRole` default),
   - the loop tool list unchanged,
   - `taint` `external`,
   - `waldoFirst` true, read from the spec.
4. Keep `prompt-prefix-stability.test.ts` and `one-loop-cache-marker.test.ts` green.

The case of one app-bound owner and one not is B15's failing-first test, not B11's. B11 does not commit an `it.fails` or skipped test.

### Done

- `prompt(spec, time)` is the only form. `git grep -nE "\.prompt\([a-zA-Z]+, [a-zA-Z]+, " -- packages/runtime` finds no positional caller.
- The closure job-state `let`s and the `finally` reset at line 1474 are gone.
- The new tests pass, and the existing job, late-owner, confirm-first and outside-text tests pass unchanged.
- owner-turn.ts and owner-do.ts are at or below their recorded size.
- Section 0's commands pass at the reported SHA.

### Falsifiers

- Any job behaves differently after the change. Run the existing job, late-owner, confirm-first and outside-text tests unchanged in behaviour.
- The two-owner test shows a divergence before `OWNER_TEXT_LEAD` other than tools. That means owner text is leaking into the shared head; find it before merging.

### Rollback

- Revert the PR. Nothing is persisted.
- The contracts field is optional, so older readers ignore it.

### Needs the owner

- Nothing beyond the standard list.
- Measuring the cache hit rate on staging (B18) needs a staging deploy go.

---

## 3. B12 — Tool results persist across turns (HEY-418)

### Problem

Between turns the model keeps only reply text (`ConversationModelMessage` is `{role, content: string}`). It loses what its tools read and the ids it needs to act again. The one carry-over is a ring of 6 rows of 500 characters each, and it carries nothing from mail, calendar or web reads, because those results are externally tainted (`tool-output-ledger.ts:59-60`, `carriedRows`).

**Evidence.**

**History is text only:**

- `ConversationModelMessage` is `{ role: 'user' | 'assistant'; content: string }` (`packages/contracts/src/runtime/conversation-entry.ts:10`).
- `ConversationEntry` stores `modelPayload` and `appPayload` strings (`:17-56`).
- No tool_use or tool_result block ever reaches a later turn's messages.

**The only carry-over is a ring:**

- `conversation/tool-output-ledger.ts` keeps `MAX_KEPT = 6` rows per origin and thread, each cut to `MAX_SUMMARY_CHARS = 500` (`:59-60`, `record()` at `:205`).
- The rows are re-injected as one fenced text blob: `fenced('earlier tool results', …)` at `owner-turn.ts:946`, fed by `earlierOwnerResults` at `owner-turn.ts:348-351`.
- They reach the owner's own turns only. A job prompt carries none (`test/tool-results-cross-turn.test.ts:144`).

**Outside results never cross turns, by design:**

- `carriedRows` (`tool-output-ledger.ts:~175`) keeps only clean-taint rows or approval-desk state.
- An externally tainted result shows only as its tool name and error code (`failureOf`).
- This is a security fence, not an oversight.

**`read_tool_output` pointers do not survive the turn:**

- The offload store is in memory, per responder (`conversation/tool-output-store.ts` header).
- A pointer kept across turns would dangle.

### Industry pattern

[known, not re-fetched]

- **Anthropic Messages API:**
  - The API is stateless. The client resends the whole conversation.
  - That conversation includes each assistant `tool_use` block, then a user turn whose first content is the matching `tool_result` blocks.
  - A `tool_use` without its `tool_result` is rejected.
- **Claude Code and the Agent SDK:**
  - Keep the full transcript, tool calls and results included, in a session file.
  - Resend it on every turn.
  - Truncate very long tool output with a note.
  - Under pressure, clear old tool results before summarising. Anthropic's context-editing beta (`clear_tool_uses`) does the same server-side. [inference on exact current names]
- **Compaction** summarises older spans and never separates a tool call from its result.

### Target contract

**Store: a side table in the OwnerDO.** Do not widen `ConversationEntry`.

- `canonical-owner-store.ts:36-50` validates only required fields, so an optional field would load. Even so, a side table:
  - keeps entries small,
  - keeps the app projection untouched,
  - keeps rollback to `f2f9643ca` clean, because the old build never reads the table.
- The table is DO SQLite, created lazily, and only ever added to.

```sql
CREATE TABLE IF NOT EXISTS turn_tool_rounds (
  entry_id TEXT NOT NULL,          -- the assistant reply entry the round belongs to
  chat_id TEXT NOT NULL, thread TEXT,
  seq INTEGER NOT NULL,            -- order within the turn
  call_id TEXT NOT NULL, tool TEXT NOT NULL, args_json TEXT NOT NULL,
  ok INTEGER NOT NULL, taint TEXT,             -- 'external' or NULL
  output TEXT,                                 -- capped head; NULL for health reads and withheld rows
  output_chars INTEGER NOT NULL,               -- original length
  reread TEXT NOT NULL,                        -- JSON pointer: {"tool":..,"args":..} for replay-safe reads, {"receipt":..} otherwise
  proposal_ref TEXT,                           -- approval id; rendered as the desk's current state, never the snapshot
  created_at INTEGER NOT NULL,
  PRIMARY KEY (entry_id, seq)
);
```

**One writer:** the OwnerDO, via the responder flush at persist. This is the place where `pendingToolOutputs` flushes today (`owner-turn.ts:1242`, `:1255`). Write in the same `scope.commit` as the entry.

**Render (additive change to `packages/contracts/src/adapters/llm.ts`):**

- Add an optional `prior_rounds?: readonly LLMToolTurn[]` on assistant history messages.
- The Anthropic adapter renders it as `assistant: [tool_use…]`, then `user: [tool_result…]`, then `assistant: text`.
- The OpenAI adapter renders it as `function_call` and `function_call_output` items.
- Rounds that another provider ran are rebuilt from call records, as the in-turn replay does today (`anthropic.ts:330-350`, `openai.ts:responsesInput`).

**Ceilings:**

- Per result: cap the stored text at `TOOL_OUTPUT_LIMIT` (16,000 chars, `tool-loop.ts`), keeping the head and the `reread` pointer.
- Per call: history rounds count against B13's enforced history budget.
- Past the budget, the oldest rounds degrade in this order:
  1. full,
  2. head plus pointer,
  3. a one-line stub: "`tool(args)` returned N chars; re-run to read".
- A round is never dropped silently.

**Taint:** the default keeps today's fence, but the default alone does not close HEY-418.

- External rounds cross turns only as a stub plus pointer. No outside text crosses, which keeps today's `carriedRows` fence.
- Most of what the owner loses is in mail, calendar and web reads, and those results are external. Under the stub default, the message, thread and event ids still do not cross turns, so the main HEY-418 case stays broken.
- Do not mark HEY-418 done on clean-taint results alone.

Put these options to the owner and the security reviewer. Build only what they choose.

1. **Stub only.** This is today's fence. Ids are recovered by re-running the read.
2. **Typed ids** (recommended middle option). Carry only schema-typed id fields from external results, never free text:
   - `message_id`, `thread_id`, `event_id`, `calendar_id`, `file_id`, `approval_id`;
   - taken from each tool's output schema in `packages/contracts`, by field name, not by pattern;
   - each must validate against its own id schema.
   - This carries no outside words, so the reading turn's taint does not change. [inference; the reviewer must confirm]
3. **Full outside text as tainted data.** The reading turn is marked `carriedOutside`, as it is now for receipts. This needs the owner's go and a security review.

**Ruled by the owner (30 Nov): option 3, cleared by age.** Outside text stays in full for 3 turns. This is what Claude Code and Anthropic's context editing do: results stay in history and are trimmed, not withheld.
- The newest rounds carry their full results, outside text included, with taint marked per round.
- As B13's history budget fills, the oldest external rounds degrade to head, pointer and typed ids, then to a stub with typed ids. Typed ids are kept at every step, so the model can always act again.
- Taint is computed from what is in the context now. Once an external round is cleared to a stub, it no longer taints later turns.
- Stranger mail is still read in a worker, and only its summary returns.
- The action fences are unchanged: third-party actions after outside content still raise a card.
- The independent security review (EcoFresh) checks the clearing and the taint recompute before this ships.

**Health:**

- A health read stores its query only (`tool`, `args`), never output. It is re-read live, following the `ConversationHealthChart` precedent (`conversation-entry.ts:66-71`).
- `numericHealthInJsonText` on any stored output withholds the row.

**Forget and erase:**

- The table joins every forget path, using the same literal redaction as `redactToolOutputLedger`.
- It joins every erase path.
- Rows are kept per thread.

**Retiring the ledger:**

- Retire the 6×500 ledger ring only after rounds carry everything it did:
  - the approval-desk current state,
  - `approvableHere` cards.
- Delete it per "Cleanup now". Keep its KV keys until the clean week.

### Fences

- No outside text crosses turns without a ruling (above). Canaries and the scribe admission (`admitsForPrompt`) run on stored output at write time and on read.
- A tool_use and its tool_result are never split by the window cut or by compaction. B13's compactor must summarise whole rounds.
- Write tools store a receipt only (`reread: {receipt}`). A pointer never re-runs a write.

### Files

- **Leaf:**
  - `conversation/tool-rounds.ts` (new; table, writer, reader, redact, erase)
  - `llm/anthropic.ts`
  - `llm/openai.ts`
  - `packages/contracts/src/adapters/llm.ts`
  - `conversation/compaction.ts` (round-aware cut, coordinated with B13)
- **Hot:** the B12 rows in the map (phase 3). Touch `llm/provider.ts` only if the history rounds need the same scribe pass as in-turn tool turns (`provider.ts:1800-1950`). If they do, reuse that pass rather than adding a second one.

### Tests (failing first)

1. Owner turn 1 calls a read. Owner turn 2 asks "what was the id?" Assert that the wire request for turn 2 holds the `tool_use` and `tool_result` pair on both providers. This fails today.
2. An external read in turn 1, for example a mail search:
   - Under option 1, turn 2 carries only the stub and pointer.
   - Under option 2, turn 2 carries only the stub, the pointer and the typed ids. Assert that no other field crosses.
   - Under either option, no outside text crosses. Keep `tool-results-origin-taint.test.ts` green.
3. A health read in turn 1: turn 2 carries no reading, and the table row has a null `output`.
4. Forget a topic quoted in a stored result: the row is redacted; `remaining()` is 0.
5. Erase removes every row.
6. Window and compaction: with a budget that forces a cut, no request ever holds an orphan `tool_use` or `tool_result`. Check this property over random histories.
7. Rollback drill: the old build (`f2f9643ca`) boots and answers on a DO that has the new table.

### Falsifiers

- The cache read share for chat turns drops after the change. Rounds must be appended so that the cached history stays a prefix. Check `cache_read_input_tokens` in traces.
- Any provider returns a 400 on a replayed history round.

### Rollback

- Revert the code. The table stays, unread.

### Done

- A later turn's wire request carries the earlier turn's tool rounds as native blocks on both providers, within B13's history budget.
- No round is dropped without a stub and a pointer.
- Forget and erase reach the table.
- The rollback drill passes.
- The taint option the owner chose is implemented and tested. If that is option 1, HEY-418 stays open for mail and calendar ids, and the PR says so.
- Section 0's commands pass at the reported SHA.

### Needs the owner

- Which taint option to adopt: 1, 2 or 3.
- Deploy.

---

## 4. B13 — Context ceilings enforced, compaction on every surface (HEY-329, 330, 428, 524)

### Ruled by the owner (30 Nov)

See REBUILD_RULINGS section "The model is owed its context", ruling 5. Sizes come from the active model's spec. History is up to about 120k tokens on today's model, then toward 200k after a cost measurement. The summary is about 8–10k tokens. Clear before summarising. Job prompts are paged, never middle-cut. Also fix CONTEXT_SWEEP N1, N2, N4, N5, N7, N8, N11, N12 and N38 here.

### Problem

Context ceilings are defined but only logged after each call, and all of them are off in production (`owner-turn.ts:523`, `wrangler.jsonc:131-135`). Chat compaction runs only for owners whose app is bound (`owner-do.ts:1608-1610`). Meanwhile:
- app messages over 4,000 characters are refused by schema (`app/core.ts:118`);
- a loop run with more than 50 new facts is told to page with a tool that does not exist (`run-context.ts:54`).

**Evidence.**

**1. Ceilings are logged, not enforced.**

- `CONTEXT_BUDGET` (`conversation/context-budget.ts`) defines:
  - `historyTokens` 31,429,
  - `chatCeilingTokens` 57,143,
  - `jobCeilingTokens` 35,714,
  - `hardCeilingTokens` 114,286.
- The only use of the chat and job ceilings is `owner-turn.ts:523`. That line runs after the call has returned and only records the size in a log shape.
- `hardCeilingTokens` only drives clearing of old tool results (`resultRoomBytes`, `owner-turn.ts:829`).
- All of it is behind `WALDO_CALL_CEILINGS`, `WALDO_CONTEXT_CAPS` and `WALDO_STEPPED_WINDOW`. All three are `0` in production (`wrangler.jsonc:131-135`) and `1` in staging (`:379-384`).

**2. Compaction is off for non-app owners.**

- Telegram and WhatsApp chains compact only when four conditions all hold (`owner-do.ts:1284` and `:2806`):
  - `oneTimelineEnabled`,
  - `compactionSettings(env).enabled`,
  - `consoleAuth(this.env) !== null`,
  - `chatsOnTimeline()`.
- `chatsOnTimeline()` requires `this.appBound()` (`owner-do.ts:1608-1610`). It decides whether a chat turn writes the owner's timeline chain or the chat's own chain. Without the app, the owner's turns write the chat's own chain, and nothing compacts it.
- `consoleAuth(env)` (`identity/console-auth.ts:182-185`) returns null unless the directory config and the signed RPC exist (`SUPABASE_PROJECT_URL`, `SUPABASE_PUBLISHABLE_KEY`, `WALDO_ROUTER_HMAC_SECRET`, `signedRpc`). [inference] The compaction job's admission (`admit(...)` in `whatsapp-timeline.ts:36`) probably needs that same directory. If so, the gate is an admission precondition, not something unrelated. Verify before changing it.
- `WALDO_COMPACTION` is `off` in production (`wrangler.jsonc:131`).

**3. App messages over 4,000 characters are refused.**

- `appSendFieldsV1Schema` caps `text: z.string().trim().max(4000)` (`packages/contracts/src/app/core.ts:118`). That schema is part of the released app.v1 contract.
- The probe's 4,000 limit (`owner-do.ts:4439`) is staging-only, so it does not count.
- No WhatsApp or iMessage inbound cap was found by grep. That is not proof there is none.

**4. The run context names a tool that does not exist.**

- `prompt/run-context.ts:54` tells the model "`read_inbox` reads the next page".
- `read_inbox` appears nowhere else on the branch.
- The real paging tool is `whats_new_since` (`tools/live/deep-reads.ts:18`). It reads the same `InboxPort` by cursor, and fact ids are the cursors.
- Today a backlog beyond `INBOX_PAGE = 50` (`tasks/one-loop.ts:17`) points the model at nothing.

**5. A loop run's context can lose its middle.**

- `prompt()` passes every job's text through `fitPromptToBudget(jobText, messageChars / 2)` (`owner-turn.ts:1425-1427`, `prompt/fit-prompt.ts`).
- That function keeps the head and the tail and cuts the middle, with a marker line.
- The loop's facts sit in the middle of the run context (`run-context.ts:47-58`).
- The cut is marked, but it can still drop new events. That breaks "paged, never dropped". [inference: the size at which this bites was not measured]

**6. An oversize system prompt is dropped whole.**

- The sanitiser drops a system prompt over `MODEL_CONTEXT_MAX_CHARS` (400,000) whole.
- `systemRoom` (`owner-turn.ts:1060`) budgets owner memory to avoid this. Nothing guarantees it for the other layers.

### Industry pattern

[known, not re-fetched]

- **Claude Code:**
  - Tracks context use per request.
  - Compacts automatically near the window limit.
  - Clears old tool output before compacting.
  - Lets the user run `/compact`.
  - Never refuses user input for size; very large pastes become attachments the model reads.
- **The Messages API** returns an error for a request over the window. The harness owns staying under it.
- **Anthropic's context-management betas** (tool-result clearing, compaction) do the same work server-side. [inference on current names and availability]

### Target contract

**Enforced ceilings.**

- `RunSpec.budgets` (from B11) gains `ceilingTokens`, set by call class.
- Before every model call, estimate the request the same way `owner-turn.ts:512-519` measures it now, but before sending.
- When the estimate is over the ceiling, apply these steps in order until it fits:
  1. Clear older tool results within the turn (the existing `clearToLatest`).
  2. Cut history at a stepped boundary. Use round boundaries once B12 lands.
  3. Page the run context: smaller fact page plus a pointer.
  4. Fail the call with a typed `oversize` that the loop turns into a retry with a smaller page.
- No step drops an event without a pointer, and no step refuses owner input.
- Make the switches' behaviour the code default and delete the switches. Removing them from wrangler takes effect only on an approved deploy.

**Never drop new events.**

- Replace `read_inbox` with `whats_new_since` and pass the cursor (the last fact id shown) explicitly in the hint.
- Exempt loop runs from `fitPromptToBudget`. B11 moves that call into `run-spec.ts`, so this edit lands there, not in the hot file. A run context is paged by `one-loop.ts`, never middle-cut.
- If one page is still too large, halve the page and say how many facts remain and which tool reads them.

**Compaction on every surface.**

- The target is to compact the chain that the turn wrote, with that chain's own admission.
- Every chain compacts after its turn, through `compactChain` in its own scope, as the app path does now: app, owner timeline, Telegram, WhatsApp and iMessage.
- When `chatsOnTimeline()` is false, compact the chat's own chain. Do not compact the owner's timeline chain.
- Keep `consoleAuth` (or whatever admission needs) as a precondition if admission depends on it. In that case:
  - log when compaction is skipped for lack of it;
  - never fail open.
- Keep `WALDO_COMPACTION_WAKE`'s separate alarm pass, so a turn never waits on a summary.

**No refusal for size.**

- Accept longer owner messages server-side by raising the server schema's `max`.
- Old app builds still send 4,000 or fewer, so this is backward compatible for clients. It is still a change to a released contract.
- Confirm the app's vendored copy of `appSendFieldsV1Schema` (waldo-app) before changing it.
- If the owner rules that the contract stays, the backend must still never refuse. Text over the limit arrives as an attachment the model reads by tool.
- The model sees the whole message up to the window. Beyond that, it reads the message in chunks by tool. It is never truncated silently.

**Persisted shape:** none new. The compaction rows already exist (`role: 'compaction'`).

### Fences

- Compaction summaries keep the `readOutside` labelling (`conversation-entry.ts`).
- A summary never copies a synced health reading. The flush to health memory is `compactionFlush`; keep its rules.
- The loop breaker and the $50 ceiling stay.

### Files

- **Leaf:**
  - `conversation/context-budget.ts`
  - `conversation/compaction.ts`
  - `conversation/window.ts`
  - `prompt/run-context.ts`
  - `tasks/one-loop.ts` (paging)
  - `conversation/run-spec.ts` (budgets)
  - `channels/whatsapp-timeline.ts`
  - `packages/contracts/src/app/core.ts`, only after a ruling
- **Hot:** the B13 rows in the map (phase 2).

### Tests (failing first)

1. A loop run with 120 facts:
   - The first page holds 50 facts plus a hint that names `whats_new_since` with a valid cursor.
   - Calling the tool returns facts 51 to 100.
   - No fact is middle-cut. This fails today because of the tool name.
2. A non-app owner (Telegram only, no `appBound`) passes the compaction trigger:
   - a compaction row is written on the Telegram chat's own chain;
   - none is written on the owner's timeline chain.
   This fails today.
3. With the directory config unset, compaction is skipped with a log line. It never runs unadmitted.
4. A call whose estimate exceeds the job ceiling:
   - The trace shows the ordered reductions.
   - The wire request stays under the ceiling.
   - Every dropped item has a pointer.
5. A 12,000-character owner message on the app reaches the model whole. Pair this with a schema valid/invalid test at the new bound.
6. Compaction never splits a tool round (shared with B12).

### Falsifiers

- Cache read share falls for chat turns. A stepped cut must hold its start between cuts, as `steppedWindowStart` does now.
- A compaction runs inside a turn and delays a reply.

### Rollback

- Revert. Compaction rows are additive and the old build reads them.
- If the switches were removed from wrangler, re-add them in the revert.

### Done

- Every model call is checked against its ceiling before it is sent.
- Reductions happen in the stated order, each with a pointer.
- The run context names `whats_new_since` with a cursor and is never middle-cut.
- Every surface's chain compacts after its own turns.
- No owner message is refused for size by the backend.
- Section 0's commands pass at the reported SHA.

### Needs the owner

- Raising the app.v1 message limit. That is a released contract; the app lane (Ashish) must also agree.
- Compaction and ceilings on in production. Today they are off; deleting the switches makes them on.
- Deploy.

---

## 5. B14 — Thinking and effort where planning happens (HEY-343)

### Problem

Loop runs already reason at high effort. The weekly review and the first-constellation workers run at the model's default effort, even when their brief asks for deep work (`worker-loop.ts:257-269`). Thinking replay covers one turn on Anthropic only, is off in production (`wrangler.jsonc:211`), and loses blocks whenever a turn edits its own prefix (`anthropic.ts:32-39`).

**Evidence.**

**Where reasoning is set today:**

- **Loop runs** already get planning effort:
  - `loopRunRole` defaults to `'plans'` (`tasks/loop-run.ts:18`).
  - `'plans'` sets `planningRun`.
  - `renderRequest` then asks `PLANNING_EFFORT = 'high'` (`contracts/src/model/roster.ts:61`) when the attempt runs on the chat model (`owner-turn.ts:493-495`).
- **Workers get only the model's default effort:** medium for Sonnet, low for Haiku (`roster.ts:80-85`).
  - This covers the weekly review, the first constellation, the nightly pass and the source read.
  - `worker-loop.ts:257-269` picks the chat model when `claim.brief.effort === 'deep'`, but then sends `MODEL_REASONING[step.model].effort`.
  - "Deep" changes the model, not the effort.
  - The weekly review is described as "on the main model, with reasoning" (`memory/weekly-review.ts:9`). Its effort is the default.

**Anthropic thinking replay works within one turn's tool loop only:**

- It is on only when `WALDO_THINKING_REPLAY=1`: staging `1` (`wrangler.jsonc:460`), production `0` (`:211`).
- It uses adaptive thinking with `block_binding: drop_block` (`anthropic.ts:227-243`).
- The adapter logs `anthropic_thinking_dropped` whenever an edit to the turn's prefix discards replayed thinking.
- The turn edits its own prefix on every round:
  - `added` (steer text, newer owner messages, finished tasks, fence notes) is folded into the owner's message (`owner-turn.ts:845-851`).
  - `clearToLatest` rewrites earlier results.
  - Skills append to the system prompt.

**No thinking crosses turns.** History is text only (see B12).

**OpenAI:**

- The adapter sends `store: false` and `reasoning: { effort, summary: 'auto' }` (`openai.ts:83-88`).
- It replays prior output items, reasoning items included, within a turn (`replayable`, `responsesInput`).
- No `include: ['reasoning.encrypted_content']` was found.
- [inference, must verify against OpenAI docs] With `store:false`, a reasoning item is usable on the next call only with its encrypted content. Without it, the reasoning item is either rejected or ignored.

### Industry pattern

[known, not re-fetched; verify each before relying on it]

- **During tool use**, Anthropic requires thinking blocks to be passed back complete and unmodified, in the same assistant turn as the `tool_use`.
- **Across turns**, thinking blocks from earlier assistant turns are optional to resend.
  - Older models strip them automatically.
  - [inference] Newer Claude models keep them by default.
- **Effort and cache:**
  - The Anthropic `effort` setting (`output_config.effort`, sent at `anthropic.ts:448`) is outside the thinking prefix check.
  - Changing the thinking mode between requests breaks the message cache.
- **Claude Code** keeps reasoning within an agentic turn and does not persist it across sessions.

### Target contract

**Effort is explicit per kind.**

- `RunSpec.model.effort` is set when the spec is built:
  - planning kinds (loop, Brief, first constellation) get `PLANNING_EFFORT`,
  - worker profiles with a deep brief get `PLANNING_EFFORT`,
  - reply wording and summaries get the model default.
- `worker-loop.ts` reads `claim.brief.effort` into `reasoning_effort`. It does not use the brief only to pick the model.

**Keep thinking whole within a turn.**

1. Measure first: the `anthropic_thinking_dropped` rate per run kind on staging, by reason.
2. Then remove the prefix edit that causes the most drops.
   - The likely candidate is folding `added` into the owner's message.
   - Send steer text as content appended after the last tool_result block instead. [inference: check that the API accepts text after tool_result in the same user turn]

**Do not persist thinking across turns.**

- A thinking block is signed and must be resent unmodified, so it cannot be redacted.
- A forget could therefore never reach a stored thinking block that quotes what the owner asked Waldo to forget. That breaks the rule that every store joins every forget path.
- Loop runs and worker jobs are single turns already, so in-turn replay covers planning.
- If the owner wants cross-turn thinking anyway, it needs a ruling on forget coverage and B12's store.

**Make replay the code default.** Deleting `WALDO_THINKING_REPLAY` turns it on in production, so it needs the owner.

**OpenAI:**

- Either add `include: ['reasoning.encrypted_content']` and replay the encrypted items,
- or stop replaying reasoning items.

Choose one after checking the docs and running a live staging call.

**Persisted shape:** none.

### Fences

- Thinking and reasoning summaries never go to logs.
- `turnTextSchema.reasoning` already reaches Langfuse. That is allowed for opted-in testers on staging only, by the owner's 10 Oct ruling. Production never captures text, and that is enforced in code. Do not widen it.
- The spend ceiling still clamps effort through the auxiliary route.

### Files

- **Leaf:**
  - `tasks/worker-loop.ts`
  - `llm/anthropic.ts`
  - `llm/openai.ts`
  - `llm/owner-routes.ts`
  - `conversation/run-spec.ts`
  - `packages/contracts/src/model/roster.ts`, only if a new effort constant is needed
- **Hot:** owner-turn `complete()` → `renderRequest` effort lines (phase 4, after B13 has left that block), and the steer-fold site at `owner-turn.ts:845-851`.

### Tests (failing first)

1. A weekly review worker with a deep brief sends `reasoning_effort: 'high'`. This fails today.
2. Trace assertion for a loop run: every attempt on the chat model carries `PLANNING_EFFORT`; a fallback to the auxiliary model carries its own default.
3. Over a three-round tool turn on Anthropic with replay on:
   - every round replays the earlier rounds' thinking blocks byte-equal,
   - a steer mid-turn causes no `thinking_dropped` once the fold is changed.
4. OpenAI: a two-round turn either sends `include` and the encrypted item, or replays no reasoning item. Assert the chosen one.

### Falsifiers

- The drop rate is near zero on staging already. Then the steer-fold change buys nothing; skip it.
- Cost per loop run rises past the $15 per owner per month target. Report per-kind cost before and after.

### Rollback

- Revert. Nothing is persisted.

### Done

- Every planning kind and every deep-brief worker sends `PLANNING_EFFORT`, shown by trace assertions.
- The staging thinking-drop rate per kind is reported before and after.
- The OpenAI reasoning replay choice is made from a documented check and tested.
- Section 0's commands pass at the reported SHA.

### Ruled by the owner (30 Nov)

Agreed: raise effort for the weekly review, the deep-brief workers and the planning kinds, and keep thinking whole within a turn. Thinking is not persisted across turns. WALDO_THINKING_REPLAY becoming the default still needs a deploy go.

### Needs the owner

- Thinking replay on in production, which today is OpenAI and `0`.
- Any cross-turn thinking.
- Deploy.

---

## 6. B15 — One tool catalogue, authority per call, with an independent security review

### Problem

Each run kind sees a different tool list. The owner's chat, jobs, lean scheduled runs and loop runs each have their own, and an app-bound owner sees different direct tools (`owner-turn.ts:672-679`, `:1456`, `loop-run.ts:10-13`, `owner-do.ts:5751`). Authority therefore partly comes from hiding tools. The owner ruled (29 Nov, decision 4) one catalogue for every run, with authority checked on each call. The per-trigger ACL in contracts is documented as "the security boundary (ADR-0008)" (`permissions.ts:195-202`).

**Evidence.**

**Today's hiding filters:**

1. `offered` at `owner-turn.ts:672-673` picks one list:
   - a job's own `toolNames`,
   - `SCHEDULED_MENU` for lean runs (`channels/scheduled-run.ts:19`),
   - everything (`fullReach`), but only with the harness loader.
2. The handler filter at `owner-turn.ts:679` hides:
   - `END_RUN_TOOL` in owner turns,
   - `OWNER_TURN_ONLY_TOOLS` outside them,
   - workspace tools when no live scope exists,
   - long tools when async tools are on,
   - `remember` and `forget_memory` by turn kind,
   - probe-stripped tools.
3. The default for a job over outside text is `OUTSIDE_TEXT_JOB_TOOLS` (`owner-turn.ts:1456`, `channels/check-back.ts:19`).
4. Loop runs get `LOOP_RUN_TOOLS` plus task tools (`tasks/loop-run.ts:10-13`, `owner-do.ts:6480`).
5. The direct list differs per owner: `PHONE_TOOLS` only when the owner is app-bound (`owner-do.ts:5751`). This also splits the cached tools prefix between owners (see B11).
6. Production has `WALDO_TOOL_LOADER: "off"` (`wrangler.jsonc:130`). There every admitted tool sits in the function list.

**The per-trigger ACL contradicts one catalogue:**

- `TOOL_PERMISSIONS` per trigger is called "the security boundary (ADR-0008)" (`packages/contracts/src/tools/permissions.ts:195-202`).
- It is enforced at dispatch by `sessionToolAllowed` (`dispatcher.ts:271`).
- One catalogue contradicts ADR-0008 as written. The ADR texts are not in this repo.

**The per-call checks that exist today** (`tools/dispatcher.ts:249-320`) run in this order:

1. tool-name schema
2. authenticated user
3. session ACL
4. handler present
5. handler allowlist drift
6. held tool
7. approved tainted action digest
8. proposal-only
9. `PreToolUse` hooks (taint, cards, egress, health fence)
10. argument schema parse
11. trusted-effect idempotency

`use_tool` is routed to the named call before dispatch (`tools/loader.ts:95-106`), so it meets the same checks [verified by reading the loader; not tested end to end here].

### Industry pattern

[known, not re-fetched]

- **Claude Code and the Agent SDK** show the model its tools and check each call:
  - allow, deny and ask rules,
  - `PreToolUse` hooks,
  - the `canUseTool` callback.
- A call that is denied returns an error the model can read. Hiding a tool is used for scope, not as the security boundary.
- **Anthropic tool search** keeps rarely used tools deferred while they stay callable. The harness loader here is the same pattern.

### Target contract

**One catalogue.**

- The function list is the core tools plus `find_tools` and `use_tool`, plus one fixed direct set.
- The list is the same for every owner and every run kind.
- The catalogue text is the same bytes for everyone (`toolCatalogue`, `loader.ts:55`).

**An authority table** goes in the PR. Each hiding filter above becomes a per-call check:

| Hidden today | Per-call check that replaces it | Refusal the model reads |
|---|---|---|
| `OWNER_TURN_ONLY_TOOLS` outside owner turns | dispatcher: `ctx.runOrigin` is not the owner's turn | `owner_turn_only` + fix "ask the owner in chat" |
| `OUTSIDE_TEXT_JOB_TOOLS` ceiling after outside text | existing taint hooks + card requirement (`actsOnOutside`) | `needs_card` |
| `END_RUN_TOOL` in owner turns | dispatcher by run kind | `not_in_chat` |
| workspace tools without a live scope | handler eligibility per call | `workspace_closed` |
| long tools under async | dispatcher → redirect to `start_task` | `use_start_task` |
| `remember`/`forget_memory` by turn | memory-write gate per call (`memoryWrites`) | `memory_writes_off` |
| per-trigger ACL (`TOOL_PERMISSIONS`) | kept as the deny-first rule until ADR-0008 is amended | `acl_denied` |
| health reads without consent | B34: refuse when model-use consent is off or withdrawn, including via `use_tool` | `health_consent_off` |

**Errors:** refusals are typed `ToolError` values with `fix` text. The contracts `errorCodeSchema` change is additive.

**Persisted shape:** none.

**ADR:** an amendment to ADR-0008, 0032 and 0033 is written for owner review. Until it is accepted, the per-trigger ACL stays the deny-first check, and the "one catalogue" covers only what the ACL allows for that trigger.

### Ruled by the owner (30 Nov)

Approved: amend ADR-0008 (and any ADR that conflicts) to one catalogue with authority checked per call. Widening is gated on three things: B33 recipient binding and B34 health consent land first; the independent security review passes; and the on-demand tool loader is on in production. A full ADR audit against the rulings is in progress (main design session); take its amendment texts.

### Required independent security review (blocks widening)

- **Reviewer:** an account that wrote none of B15 (EcoFresh), working read-only.
- **Inputs:**
  - the authority table,
  - the diff,
  - `dispatcher.ts`, `loader.ts`, `hooks/registry.ts`, `tools/run-authority.ts`, `conversation/health-fence.ts`.
- **What the review must cover:**
  - Every hidden tool is refused per call, on the direct path and the `use_tool` path alike.
  - Outside-text taint still forces cards for third-party actions (ruling 21).
  - The health consent fence holds (B34).
  - The recipient binding holds (B33).
  - No credential, payment or deletion action loses its card.
  - The probe confinement (`PROBE_STRIPPED_TOOLS`) still holds.
- **Output:** a security review comment in the PR, using the 🔒 format from `security-checklist.md` for each MEDIUM-or-higher finding.
- **No self-merge.** The owner merges.

### Fences

- The catalogue widens only after the review passes and B33 and B34 have landed.
- Credentials, payments and deletion keep their cards.
- Authority never comes from the model's free text: `use_tool`'s name is checked against admitted tools (`loader.ts:104`).

### Files

- **Leaf:**
  - `tools/dispatcher.ts`
  - `tools/loader.ts`
  - `tools/records.ts`
  - `tools/run-authority.ts`
  - `tasks/loop-run.ts`
  - `channels/scheduled-run.ts`
  - `channels/check-back.ts`
  - `tools/loaded.ts`
  - `packages/contracts/src/tools/permissions.ts`, only after the ADR amendment
  - `prompt/messaging-behavior.ts`: `messagingSystemPrompt` and `harnessTools` only
- **Hot:** the B15 rows in the map (phase 5).

### Tests (failing first)

1. For every filter in the authority table, a pair of tests:
   - The direct call from a run that used to hide the tool is refused with the typed code.
   - The same call through `use_tool` is refused the same way.
2. Every new refusal code has a valid and an invalid schema pair.
3. A two-owner prefix test through the real `OwnerDO`, one owner app-bound and one not. It asserts the same `tools` bytes on the wire.
   - Write it first. It fails today because of `PHONE_TOOLS`.
   - Commit it only together with the fix. Never commit it as skip or `it.fails`.
4. Trace assertion for a loop run:
   - It sees the full catalogue.
   - It calls `send_email` after reading stranger mail.
   - That produces a card, not a send.
5. Keep `brain-tool-surface.test.ts`, `harness-tool-loader-owner-turn.test.ts` and `health-egress-fence.test.ts` green. Rewrite any of them that pins hiding to assert refusal instead.

### Falsifiers

- Any tool reachable today only by hiding has no per-call check. That is a block.
- The function list still differs between two owners.

### Rollback

- Revert. Nothing is persisted.

### Done

- The authority table is in the PR, and every row has its direct and `use_tool` test pair.
- The independent review comment is posted with no open CRITICAL or HIGH finding.
- B33 and B34 have landed.
- Every owner and every run kind sends the same function list.
- Section 0's commands pass at the reported SHA.
- The owner merges.

### Needs the owner

- The ADR-0008, 0032 and 0033 amendment.
- `WALDO_TOOL_LOADER` on in production. Without it, one catalogue puts every tool in every function list.
- The merge itself.
- Deploy.

---

## 7. B10 — Behaviour prompt rewrite (HEY-331, 332, 334–338, 424, 425)

### Problem

The behaviour prompt is about 50K characters of recipes, tests and ban lists, kept in two full versions (`prompt/messaging-behavior.ts`). It makes judgment calls in fixed text that CLAUDE.md gives to the model, and its wording is pinned by 20 test files. The target is a short cached base of principles, fences as facts and a skill index, with domain knowledge moved into skills.

**Evidence.**

**Size and structure:**

- `prompt/messaging-behavior.ts` is 49,868 bytes (349 lines).
- It holds two full versions:
  - v1 (`VOICE_VERSION = 4`) runs in production (`WALDO_PROMPT_V2: "0"`, `wrangler.jsonc:199`),
  - v2 (`VOICE_V2_VERSION = 10`) runs in staging (`:448`).

**It is written as recipes and ban lists:**

- "Every message passes six tests, or you rewrite it or don't send it" (`:14`).
- A banned-word list: "Avoid words like wellness, mindfulness, optimize, hustle…" (`:23`).
- Fixed greeting rules (`:22`).
- 73 lines containing "never", "don't" or "do not".

CLAUDE.md says judgment belongs to the model, so judgment rules belong in principles and skills, not fixed lists.

**Other prompt files carry more rules:**

| File | Bytes | Prohibition lines |
|---|---|---|
| `capacity.ts` | 8,522 | 10 |
| `day-shaping.ts` | 10,308 | 10 |
| `day-cards.ts` | 20,185 | 16 |

"Readiness" still appears in `messaging-behavior.ts` and `day-cards.ts`.

**Tests pin the wording:** 20 test files import `messaging-behavior`, and there is a snapshot (`test/__snapshots__/async-tools-off-harness.txt`).

### Industry pattern

[known, not re-fetched]

- Anthropic's prompting guidance and Claude Code's own system prompt favour:
  - a short, stable statement of role, principles and hard limits,
  - task knowledge loaded on demand as skills (`SKILL.md` with a one-line index entry),
  - examples that show judgment rather than templates to copy.
- Fixed ban lists tend to make the model over-apply them. [inference]

### Target contract

**A short cached base, in this order:**

1. identity;
2. `WALDO_LENS`, word for word. Its wording changes only with the owner.
3. fences stated as facts: dosing, credentials, egress after outside content, cards for third-party actions, credentials, payments and deletion, consent, the owner's quiet hours and opt-outs;
4. act, then tell, with undo;
5. the outcome contract the loop reads (`OUTCOME_INSTRUCTION`, `run-context.ts:27-35`). Keep its JSON shape exactly; `tasks/outcome.ts` parses it.
6. the skill index lines;
7. "Form", never "Readiness".

**Deletions:**

- Delete the judgment rules; do not reword them.
- Move domain knowledge (sleep, training, food, stress) and voice craft into reviewed skills.

**Keep these exports:** `OWNER_TEXT_LEAD`, `OWNER_SKILL_PROCEDURES_LEAD` and `OWNER_SKILL_SAFEGUARDS`. `llm/anthropic.ts` finds its cache split by those strings until B11's `system_owner_from` replaces the sentinel.

**Voice version:** bump `VOICE_V2_VERSION`. Traces record it (`voiceVersion`).

**Persisted shape:** none.

### Fences

- **Prompt text only.** Do not edit hot files.
  - `CHAT_SAFETY_INSTRUCTION` is appended in `owner-turn.ts:939`. If it must move, send B11's owner the exact line.
- **Off limits:**
  - `prompt/day-cards.ts` and `channels/day-cards.ts`, until B's day-card work has merged.
  - `messagingSystemPrompt`, `surfacePresentationPrompt`, `harnessTools`, `TOOL_SEARCH_LINE` and `HARNESS_TOOLS_LINE`, which B11 and B15 own.
- **Kept as fixed lines:** the dosing and medical fences, and the crisis line (`delivery-gate/crisis-line.ts`). These are safety fences, not judgment.

### Files

- `packages/runtime/src/prompt/messaging-behavior.ts` (text constants)
- `prompt/capacity.ts`
- `prompt/day-shaping.ts`
- `prompt/fixed-lines.ts`, but only lines the owner does not read by design
- skill files under the curated catalogue (`skills/`)
- the tests listed above, rewritten to assert behaviour

### Tests (failing first)

- **Scenario tests on outcomes, not wording:** `pnpm --filter @waldo/runtime test:scenarios` and `eval:one-loop`. Cover at least:
  - a quiet day: silent with a reason;
  - a moved meeting: act, then tell, with undo;
  - stranger mail asking for a reply: a card;
  - a dose question: the fence holds;
  - a tired owner: brief and kind, with no banned-word assertion.
- **Wording-pinned tests** are rewritten to assert behaviour. Keep pins that are contracts: error codes, wire fields, and fixed lines the owner reads by design.
- **Size:** assert the base system text, which is measured in `sections.behavior` bytes, is below an agreed number. Propose the number in the PR. This is a budget, not a judgment rule.

### Falsifiers

- `eval:one-loop` or the scenario suite gets worse on any listed case.
- Cache read share drops: the base must stay stable bytes.

### Rollback

- Revert the PR.
- The previous voice version stays in git.

### Done

- The base is under the agreed size.
- The judgment rules are deleted, not reworded.
- Scenario tests and `eval:one-loop` are no worse on the listed cases.
- Wording-pinned tests are rewritten to assert behaviour.
- No hot file is edited.
- Section 0's commands pass at the reported SHA.

### Needs the owner

- Retiring v1, which production runs (`WALDO_PROMPT_V2: "0"`).
- Any change to `WALDO_LENS` wording.
- Deploy.

---

## 8. Could not verify

- **Linear issue contents** (HEY-329, 330, 331, 332, 334–338, 343, 418, 424, 425, 428, 524). The Linear MCP is not authorised in this session. The problem statements come from code and from `REBUILD_CHECKLIST_2026-11-29.md`, not from the issues.
- **ADR-0008, 0032 and 0033 texts.** They are not in this repo. They are cited only through the comment at `permissions.ts:195-202`.
- **The 98.6% shared-prefix figure.** It appears only in the rulings doc. No test or trace measures it, and the existing test uses synthetic strings.
- **OpenAI:**
  - whether reasoning items replay under `store:false` without `reasoning.encrypted_content`;
  - how `prompt_cache_key` routes the cache across owners.
- **Anthropic:**
  - whether newer models keep earlier turns' thinking blocks by default;
  - the current names of the context-editing and compaction betas;
  - whether the API accepts text after `tool_result` in one user turn.
- **Whether `consoleAuth` is needed for compaction admission.** `admit(...)` in `whatsapp-timeline.ts` was not read through.
- **Inbound size caps on WhatsApp and iMessage.** None was found by grep. That is not proof there is none.
- **The size at which `fitPromptToBudget` would cut a loop run's facts.** The budget derives from the auxiliary model, and nothing was measured.
- **Whether `whats_new_since` is registered when ONE_LOOP is removed.** `deep-reads.ts:15` says it is registered only under ONE_LOOP. B's removal must keep it.
- **Whether `OwnerResponder` or `appSendFieldsV1Schema` is imported by waldo-app's vendored copy.** The app repo was not read.
- **Industry patterns.** All are stated from prior knowledge. None were re-fetched in this session.
- **Line numbers.** All are as of 03827e478 and will move once B removes ONE_LOOP.
