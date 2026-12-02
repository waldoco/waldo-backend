# Instruction tuning handover (2 December 2026)

After the S7 wave, what Waldo does is mostly up to the model, and changing it is mostly a matter of instruction tuning. This note covers:
- where each kind of instruction lives;
- who writes it;
- how to change it safely;
- which tests pin structure, so they must be kept, and which pin wording, so they don't exist and must not be added.

The source of truth is the code at the commit you are on. Before relying on this note, check it against `packages/runtime/src/prompt/` and the tests named here.

## The three kinds of text

| Kind | What it is | Who writes it | Changes when |
|---|---|---|---|
| **Base text** | The behaviour prompt every run and every owner turn shares. It is cached, so it must be byte-identical across owners. | Engineers, by PR | Waldo's job, voice or rules change |
| **Notes** | Short text a particular run carries: why the run woke, its purpose, the night line, the standing goal, the first-run note. | Code at wake time (fixed strings); the standing goal is seeded into Waldo's own notes | A run kind's purpose changes |
| **Memory** | What Waldo knows about this owner: memory files, the life model (claims and constellation), Waldo's notes, goals, the owner's own instructions | Waldo, from runs and worker proposals; the owner, by correcting it | Every run, by the model's own judgment |

How to choose where a change goes:
- If the change holds for every owner and every run, it goes in the base.
- If it holds for one kind of run, it goes in that run's note.
- If it is about one owner, it goes in memory, and Waldo writes it. Never hard-code something about one owner.
- If you find yourself writing a case ("when a meeting has no agenda…"), you're probably in the wrong layer. Per the 2 Dec owner ruling, state the principle the case is an instance of. The worked examples show the judgment, and their subjects are kept apart from every scored eval task.

## Where each lives

### Base text (cached, the same for every owner)

- **`packages/runtime/src/prompt/messaging-behavior.ts`.** The behaviour prompt, assembled in `behaviour()` in this order: identity, the Waldo lens, what the host holds, `VOICE`, writing, "Being ahead of them", "Between their messages", Waldo's words, tasks, worked examples, doing things, health, remembering. `OWNER_TEXT_LEAD` marks where per-owner text begins; nothing before it may vary by owner. `VOICE_VERSION` versions the whole behaviour prompt.
- **`packages/runtime/src/conversation/safety-flag.ts`.** `CHAT_SAFETY_INSTRUCTION`, which asks the model for the structured safety flag. Code adds the crisis line; it matches no wording.
- **Tool descriptions.** The model reads each description with its tool, so these are base text too:
  - `packages/contracts/src/tools/schemas/*`: public tool contracts. Change description text only; schema shape is a contract change.
  - `packages/runtime/src/tools/live/*`: runtime tools. `google.ts` belongs to the connectors lane.
  - `packages/runtime/src/tools/records.ts`: the namespace lines that tool search shows.
  - `packages/runtime/src/tools/loader.ts`: the catalogue that `find_tools` and `use_tool` read from.
- **`packages/runtime/src/memory/health-rules.ts`.** What memory keeps about health, shared by the Remembering section and the background passes.
- **`packages/runtime/src/prompt/fixed-lines.ts`.** The few owner-facing lines no model writes (a retried turn, a background task with no model). They follow `VOICE`.

### Per-run context and notes (not cached across owners)

- **`packages/runtime/src/prompt/run-context.ts`.** What a loop run sees after the base:
  - the standing files and the told-today record;
  - new facts since the last run, paged and never dropped;
  - timers;
  - "What's ahead": pointers into the rest of today and the next 7 days, none of it read yet;
  - the inventory of what exists, with the tool that reads each;
  - `OUTCOME_INSTRUCTION`, which explains how to end a run: `end_run`, send or ask, timers and the rhythm op.

  The wakes lane owns this file's logic and `OUTCOME_INSTRUCTION`.
- **`packages/runtime/src/prompt/turn-prompt.ts`.** The owner-turn equivalent: the stable head, then the turn context that rides each message.
- **`packages/runtime/src/tasks/loop-jobs.ts`.** Notes the code writes when it arms a run:
  - `BASELINE_NOTES`, the purpose of the Brief, Check-in and Close;
  - the heartbeat's beat note.

  These say what a run is for, not what to check. The base's "Between their messages" questions already go with every run, so don't repeat them here.
- **`packages/runtime/src/channels/night.ts`.** `nightLine`: night is context the model weighs (29 Nov ruling), not a send gate.
- **`packages/runtime/src/onboarding/core-set.ts`.** `FIRST_RUN_NOTE` for the first run and for a re-onboarding first run. The onboarding lane owns it.
- **`packages/runtime/src/onboarding/know-the-owner.ts`.** The standing goal ("know the owner"). It is seeded at the top of Waldo's notes, so every run reads it first. It is written as principles, with no case, cadence or time window.
- **Worker briefs** (`packages/runtime/src/tasks/profiles.ts`, `worker-loop.ts`). A task worker sees only its brief and its profile's tools.

### Memory (per owner, written by the model)

- **Memory files.** `packages/runtime/src/memory/memory-files.ts` holds the four core files plus topic files, with every revision kept. `memory-files-context.ts` shows every file whole and in a fixed order; nothing is cut.
- **Life model.** `packages/runtime/src/memory/life-view.ts` reads the claims (spots) and the constellation tables. Only the brain writes them, from worker proposals.
- **Goals, notes, the owner's instructions and the skill catalogue.** These appear after `OWNER_TEXT_LEAD`.

To change what Waldo does for one owner, don't edit code. The owner says it, or Waldo learns it, and it lands in memory. Base text should only tell Waldo how to keep and revise memory.

## How to change base text safely

1. **Read the voice guide, the research and the rulings.**
   - Read `docs/foundation/WALDO_PERSONALITY_AND_VOICE.md` and `docs/planning/MODEL_INSTRUCTIONS_REVIEW_2026-12-02.md`, which holds the findings, the rewrites and the general help map in §3a.
   - Read `docs/planning/WALDO_PROACTIVITY_LENS_2026-12-02.md`: how executive assistants, life admin, health coaching and current assistants handle proactivity, ending in 15 principles. Version 17 of the base draws on it.
   - The team's rule (2 December): core loop changes go through instructions only, and new features come as skills.
   - The rulings bind the text: freedom first; the closed fence list in `CLAUDE.md`; settings never make Waldo dumb; health reaches the owner's own channels.
   - A line that gates, caps or says "never" outside the fence list is a bug.
2. **Write a principle, not a case.**
   - Keep the verbs open ("protect, move, hand off, prepare or tell them").
   - Prefer one line that generalises to three lines that enumerate.
   - Don't repeat in the base what a tool's description already says.
3. **Bump `VOICE_VERSION`.**
   - Add a changelog row in the voice guide.
   - Add the new version to `VOICE_DIGESTS` in `test/messaging-behavior.test.ts`. If the `VOICE` block itself is unchanged, the digest repeats.
4. **Regenerate snapshots and read the diff.**
   - Run `npx vitest run test/async-tools.test.ts test/messaging-behavior.test.ts -u` in `packages/runtime`.
   - `test/__snapshots__/async-tools-off-harness.txt` is exactly what the model reads. Its diff goes in the PR body.
5. **Keep the eval maps in step.** If you add, rename or remove a bullet under "Being ahead of them", "Between their messages" or "Writing for where it lands", update `evals/nightly/rules.ts` `RULE_COVERAGE`. Each anchor must match exactly one bullet and name existing scenario ids.
6. **Keep worked examples off scored subjects.**
   - A new example needs its subject words in `test/nightly-eval-prompt-examples.test.ts` `SUBJECTS`.
   - No scored task may use those words. A deck and a landlord both failed this; check with `grep -rliw <word> evals/nightly evals/one-loop`.
7. **Watch the size budget.** `test/messaging-behavior.test.ts` caps every delivered text; it is 21,000 bytes at version 18. Raise it only with a written reason in the test comment. Trim duplication first.
8. **Run the local gate** in the locked environment (`npx -y pnpm@10.34.4`):
   - typecheck;
   - the affected tests;
   - `--config vitest.scenarios.config.ts`;
   - `--config vitest.owner-ingress.config.ts`;
   - `verify:guards`, both halves.

   Name any pre-existing reds in the PR body. `guard-pgtap` can't run on macOS.

## Which tests pin structure (keep them) and which would pin wording (don't add them)

Keep these. They pin structure and behaviour:
- **`test/messaging-behavior.test.ts`:**
  - the `VOICE` digest per version, which forces a version bump;
  - the size budget;
  - a stable snapshot per surface;
  - the tool-search line adding only itself;
  - surface facts, such as reactions or steering, appearing only where the surface supports them.
- **`test/one-loop-cache-marker.test.ts` and `test/memory-files-cache.test.ts`.** The cache split at `OWNER_TEXT_LEAD`: per-owner text never enters the cached block.
- **`test/async-tools.test.ts` file snapshots.** The text the model reads, kept so a PR can show its diff. Regenerating them is expected, not a failure.
- **`evals/nightly/rules.ts` with `test/nightly-eval-ablation.test.ts`.** Every rule maps to scenarios that test it, so rules can be pruned by ablation.
- **`test/nightly-eval-prompt-examples.test.ts`.** Examples stay unlike every scored task, so evals measure judgment, not recall.
- **`evals/nightly/personality-scenarios.ts` and `health-scenarios.ts` `PROMPT_LINES`.** These quote the lines a scenario scores, and they break loudly when a line is reworded. Update the quote to the new line.
- **Tool description length checks.** Some tests cap a description: `get-health-tool` at 1,024, the deep reads under 400. A description over the provider's limit once caused a staging rollback.
- **`test/night.test.ts`.** Asserts behaviour: the night line names night, says a message may wake the owner, points at end_run and holds no numbers.

Don't add a test that asserts a phrase of the prompt, except to pin a fence or a contract (1 Nov owner ruling: no wording protections). Behaviour is proven by scenario evals through the real loop. Per the 2 Dec ruling, live evals run by hand at milestones.

## What S7 added last (2 December)

| What | Where | Deploy |
|---|---|---|
| `list_loops`: the whole ledger of loops, open and closed, searchable, 50 per page with `next_cursor` and no cap. A mail follow-up or a loop set after outside content is labelled as someone else's words. | `runtime/src/channels/loops.ts`; contracts `schemas/loops.ts`; pointers in the run's loop list, "What's ahead" and the inventory. #2473 (37d63f2c1). | 10 |
| Waldo's own skills in every run: `skills_list` names them after the reviewed catalogue, `skills_load` loads them, and `write_skill` (brain-only) writes or revises them. | `runtime/src/skills/curated-host.ts`, `owner-skills.ts`; contracts `schemas/skills.ts`. Branch `claude/s7-own-skills`. | after 10 |
| Fence on `write_skill`: the model's malicious-intent flag. Outside text alone doesn't block a write; it marks the version `from_outside`, and a later load of it is quoted as data. | `tainted: { refused: 'flagged' }` in `tools/records.ts`; `TAINT_FLAG_REFUSED_REASON` in `hooks/registry.ts`. | after 10 |
| The owner's skill controls: read, edit, accept or reject Waldo's proposal, and remove. A removal locks the skill, so Waldo can't write it back; only the owner's own edit restores it. | `POST /app/v1/skills/edit` (`output/screen-routes.ts`); the app guide's skills row. | after 10 |
| Base version 18: when the owner opens the app, make Home current and act on anything due. | `messaging-behavior.ts` "Between their messages"; structure test in `one-loop-reads-owner-do.test.ts`. | after 10 |

Two things to know when tuning around them:
- Each new tool adds its name to its group's catalogue line. `harness-tool-loader-owner-turn.test.ts` caps the catalogue at 1,150 tokens (est.); it measured about 1,120 with both tools.
- There are fewer than 10 tools per namespace (`brain-tool-surface`). list_loops sits in `memory` because `reminders` was full.

Still open, from the S7 parity table (shared notes, `s7-harness-parity-2026-12-02.md`):
- Steer and stop a reply or run in progress from the app, WhatsApp and iMessage. Background tasks stop from the app from deploy 10.
- Ledger fields for direction and "what shows it's done". These need a loops migration.
- A code sandbox (ruling 15: later).
- Worker context kept whole on resume.

## Ownership at handover

| Area | Owner lane |
|---|---|
| Base prompt, tool description text, `health-rules.ts`, `nightLine`, `BASELINE_NOTES` text | instruction tuning (was S7) |
| `run-context.ts` logic, `OUTCOME_INSTRUCTION`, the heartbeat and the beat note, the loop-jobs logic | wakes (S6) |
| `onboarding/*` (standing goal, `FIRST_RUN_NOTE`) | onboarding (S2) |
| Waldo's notes, the life view, memory file tools | memory (S4) |
| `tools/live/google.ts` | connectors (S3) |

When an edit crosses a line in this table, message that lane before pushing, and rebase after its merges.
