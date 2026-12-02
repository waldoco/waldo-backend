# Waldo harness: a reading guide

This guide is for reading Waldo's core loop by hand: what the model is told, the code that runs it, how memory and reach-out work, and where code still decides something for the model.

It was written at integration `8c995bc31` (2 December 2026). Paths are under `packages/runtime/src` unless they say otherwise. Line numbers drift, so search for the named constant if a line has moved.

## 1. Read the instructions exactly as the model sees them

The rendered system prompt is kept as test snapshots. These are the actual text, not a summary:

| File | What it is |
|---|---|
| `packages/runtime/test/__snapshots__/async-tools-off-harness.txt` | The full base prompt of a run on the harness loader (staging). It covers: who Waldo is, Waldo's lens (10 principles), what the host holds (the fences, stated as facts), voice, writing for where it lands, being ahead of them, and more. |
| `packages/runtime/test/__snapshots__/async-tools-off-router.txt` | The same prompt on the older router (production until its go). |
| `packages/runtime/test/__snapshots__/messaging-behavior.test.ts.snap` | The behaviour section, per run kind. |

The sources that build that text:

| File | Holds |
|---|---|
| `prompt/messaging-behavior.ts` | Voice, writing, being ahead, what the host holds (cards, flag, credentials, settings), and the health rules lead. |
| `prompt/fixed-lines.ts` | The fixed lines of the cached base. |
| `prompt/turn-prompt.ts` | How an owner turn's prompt is put together; quoting of outside text. |
| `prompt/run-context.ts` | What a run Waldo starts sees, after the cache marker: standing files, every new fact, and the inventory (§3). |
| `prompt/fit-prompt.ts` | Fits the prompt to the model's window by paging, never dropping. |
| `prompt/day-cards.ts`, `prompt/update-cards.ts`, `prompt/skip-update.ts` | Text for the day cards (Brief, check-in, close) and for update and skip runs. |
| `memory/health-rules.ts` | What memory may keep about health (#2375). |
| `onboarding/goal.ts` | The owner's own setup goal, kept as a quest. |
| #2390 (in flight) | The standing "look after this person" goal, seeded into Waldo's notes on every run, written as principles. |
| `packages/contracts/src/tools/schemas/*` and each tool's `description` | Tool descriptions are part of what the model reads. #2353 loosened 8 caging lines. |

## 2. The loop: one path for every run

| Step | File | What happens |
|---|---|---|
| Wake | `channels/owner-do.ts` (`OwnerDO`, about 6,600 lines) | The per-owner Durable Object, and the only writer of memory, chats and approvals. It receives the owner's messages, ingress facts, timers, worker results and the sign-up `start`. |
| Owner turn | `channels/owner-turn.ts` (`createOwnerResponder`) | Builds a chat turn: history, compaction, memory files, recall, tools, then runs the loop. |
| A run Waldo starts | `tasks/one-loop.ts` (`runJob`), `tasks/loop-run.ts` | A loop run from facts, a baseline day card or a timer. It reads `inbox.since(cursor)` and the standing files, then runs the loop. Quiet hours hold only its message (#2358). |
| The loop | `conversation/tool-loop.ts` (`runToolLoop`) | Model, then tool calls (up to 4 reads in parallel), then results, repeated. It handles round and time budgets, the tool-output store, and the resume seam for approval resume (#2383). |
| Tools | `tools/loader.ts` (`find_tools`, `use_tool`), `tools/dispatcher.ts` | One catalogue: a core set up front, the rest through `find_tools`. Every call is checked in the dispatcher. |
| Fences | `hooks/registry.ts` | The closed list, per call: cards (`deletionNeedsCard`, `speakSettingNeedsCard`, sends), recipient binding, `flag_stranger_content`, `ownerAsked`, and the `boundToObservedSource` grounding check. |
| Credentials | `scribe/sanitiser.ts` | Removes credentials and canaries. `ownerHealthAllowed` lets health through to the model, the owner and sends (#2373), and keeps it out of logs, audit, R2 and the outbox record. |
| End | `tools/live/end-run.ts` | `send`, `ask_owner`, `follow_up` (with timers) or `nothing_to_send`, with a reason of up to 2,000 characters that never goes to logs. |
| Workers | `tasks/worker-loop.ts` | The same loop for long or parallel work. Workers return results or proposals for the brain to apply once, and can raise the flag (#2366). |
| Compaction | `conversation/compaction.ts` | Summarises long history on every surface, after flushing memory files (#2334, #2344). |

## 3. What a run sees

From `prompt/run-context.ts`, in order:
1. The fixed cached base: instructions and the tool catalogue. It carries no per-owner text.
2. The memory files (when `MEMORY_FILES` is on, as it is in staging), then the goals, the life-model summary, the told-today record, the time and zone, and quiet hours.
3. Every new inbox fact since the last run, in order and unfiltered. A long backlog is paged at 50 per page (`INBOX_PAGE`) and says so.
4. An inventory of what exists, each with the tool that reads it.

The model fetches everything else itself: mail, calendar, health and history.

## 4. Facts: what wakes Waldo

`packages/contracts/src/inbox/facts.ts` defines these facts:
- `mail` and `mail_state` (read, archived, starred);
- `reaction`;
- `calendar` (created, updated, moved, cancelled);
- `health_landed` and `health_changed`;
- `device` (charging, focus, screen time, zone change, owner woke, sleep plan);
- `app_open`, `contact`, `location`, `weather` and `onboarding`.

Ingress writes them, and each one can wake a run. Since #2382, health changes arrive only as facts the model judges; the code-chosen trigger is gone.

## 5. Memory

| Store | File | Notes |
|---|---|---|
| Memory files | `memory/memory-files.ts`, `memory/memory-files-context.ts`, `memory/memory-file-tools.ts` | Four core files, plus topic files Waldo creates (`people/<name>.md`, `projects/<name>.md`, `health/<thread>.md`). They live in the owner's SQLite, and every revision is kept. The owner's lines are tagged `[owner]` and never overwritten; lines written after reading outside content show as `[outside]`. A single `memory_files` tool can view, write (with the revision read), create, rename and retire. The core files load whole on every run; topic files are listed with a summary. |
| Life model: spots and constellations | `memory/claims.ts` (about 2,300 lines), `memory/constellation-join.ts`, `memory/night-upkeep.ts` | A spot is a claim: dated, with a kind, a source and a status. A constellation is a node resting on two or more spots. The join is a worker proposal that the brain applies through `applyPromotion`. It runs from the night upkeep, or whenever the model calls `join_life_model` (#2360). The owner's correction wins, and a pattern the owner dismissed isn't rebuilt. |
| Told today | `output/told-today.ts` | Everything Waldo said or did on any surface, and the owner's replies. Every run reads it. |
| Health | the Supabase health plane, read through `get_health` | Read live and never mirrored. Memory keeps Waldo's reads in words and numbers (#2375). |
| Open loops and follow-ups | `channels/loops.ts` | Waldo's own follow-ups, with a backstop of `SELF_LOOPS_PER_DAY = 48`. |

## 6. Reach-out: how Waldo decides to speak

There's no code rule for when to speak. A run ends with `end_run`, and the model chooses to send, ask, follow up with a timer it sets, or send nothing.

The base prompt's "Being ahead of them" section gives the judgment. The only code limits are:
- the owner's when-and-where settings, which hold the message, not the run;
- the closed fences;
- the spend stop.

The three day cards (Brief, check-in and close, in `prompt/day-cards.ts` and `channels/day-cards.ts`) are baseline runs that Waldo may adjust. #2390 adds the standing goal: notice what needs the person, decide what to read and how far back, set your own check-backs, question "nothing to do", and learn on every run.

## 7. Where code still decides something for the model

This section is an audit at `8c995bc31`. Each item is outside the CLAUDE.md closed fence list unless marked otherwise. Status says whether someone owns it.

| Where | What it does | Status |
|---|---|---|
| `channels/owner-turn.ts` around lines 121 and 822–846 (`EXTERNAL_DATA_MAX_BYTES = 32_768`, `admitsExternal`) | Earlier results and receipts drawn from outside content join an owner turn only if they're under 32 KB and the sanitiser passes them unchanged at the `system_prompt` destination. Anything larger, or anything the sanitiser would alter, is dropped, not paged. | **New finding, unowned.** It goes against "never drop, page instead". |
| `conversation/tool-loop.ts` around line 24 (`capToolOutput`) | Output over 16,000 characters is stored and paged when the run has an offload store. Without one, it is cut, with "narrow the request". The store is also bounded, and a tail beyond it is "NOT retrievable". | **To check:** which runs have no offload store, and whether the store bound cuts real results. |
| `tasks/worker-loop.ts` around lines 120–139 (`NOTE_MAX`, `TOOL_OUTPUT_MAX`) | A worker's resumed checkpoint cuts its dropped-steps note at 4,000 characters, and the first output at 32 KB. | **To check:** it may lose context on long tasks. |
| `MODEL_SET_WAKES` (`channels/loops.ts`, registry `waldoOwnFollowUp`) | A switch still governs the bounds on Waldo's own follow-ups. | **Ruled; lane B is retiring it.** Both behaviours stay on, with a backstop only. |
| `HEALTH_ACTIONS` | A switch hides the health-protocols skill. | **In #2381's body** for the next session. |
| `memory/claims.ts`: outside-content runs and number bans | Body and mind claims are kept out of runs that read outside content. | **#2377 (draft).** |
| `onboarding/goal.ts` | The setup goal is refused when the owner already has "as many open quests as a turn can carry". | **To check:** it's a count cap on goals. |
| `llm/time-budget.ts` (`TURN_TIME_BUDGET_MS = 120_000`, `ALARM_TURN_BUDGET_MS = 14 min`) | An owner chat turn gets 2 minutes, and a run Waldo starts gets 14. Rounds are derived from the time left. | **Platform backstop, on the list.** Long work goes to workers (`TASK_MAX_ROUNDS = 200`). |
| `channels/loops.ts` (`SELF_LOOPS_PER_DAY = 48`) | A daily cap on Waldo's own follow-ups. | **Loop backstop, on the list.** |
| The older tool path (`OUTSIDE_TEXT_JOB_TOOLS` and the hand-picked lists) | Production only, until its go. | **#2381**, then delete. |
| Switches in `packages/runtime/wrangler.jsonc` | About 95 per environment. In staging every behaviour switch is on, except `CONSOLE_GOOGLE_SIGNIN` (waiting on the owner's allowlist) and `UNDO_SEND_HOLD_MS=0` (a ruling). | **Cleanup:** delete the always-on ones (the #2325 audit lists them). |

## 8. How to check a change still keeps the model free

- Read the two snapshot files after any prompt change; the diff shows the model's new instructions.
- `npx -y pnpm@10.34.4 verify:guards`. `guard-context-restrictions` refuses a new cap or drop unless it's marked `fence: <which>`.
- Scenario tests run through the real loop: `vitest.scenarios.config.ts` and `vitest.owner-ingress.config.ts`.
- Judge behaviour on real Langfuse traces across many situations, never on one example.
