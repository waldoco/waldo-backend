# Hand-off to the Ansh, Ark and EcoFresh accounts (30 November 2026)

You are building part of Waldo's agent harness on your own, without waiting on anyone. The owner (Shivansh) and the main design session review your work later. This file tells you what to build, how to think, how to decide when you're stuck, and what you must never do. Read it fully, then your brief.

## 1. Read first, in this order

All on branch `origin/claude/rulings-30-nov` of `waldoco/waldo-backend` unless named otherwise:

1. `CLAUDE.md` and `.claude/rules/` (posture, mental-model, language, security-checklist).
2. `docs/planning/REBUILD_RULINGS_2026-11-29.md`, all of it. This is the law. Sections "The model is owed its context" (rulings 1–17) and "Cleanup now" are the newest.
3. The new ADRs on `Pin4sf/waldo-brain`, branch `adr/one-loop-rulings-20261130` (draft PR #71): ADR-0088 one loop, 0089 one tool catalogue, 0090 approvals and cards, 0091 the life model and memory files.
4. `docs/planning/HARNESS_BRIEFS_2026-11-30.md`: section 0 and section 1, then your own briefs.
5. `docs/planning/CONTEXT_SWEEP_2026-11-30.md`: the restrictions still in code. Several are yours.
6. The code at `origin/claude/rebuild-integration`. That is the branch you build on.

Where these disagree, the order of authority is: the owner's rulings, then CLAUDE.md, then the new ADRs, then the briefs, then old docs. The source and its tests are the truth about what exists now.

## 2. What Waldo is, and the philosophy you build by

Waldo is a personal agent for high-agency knowledge workers. It runs their day around their health: wearable data, mail, calendar, people and memory. It acts on their behalf and tells them what it did. One brain per owner (`OwnerDO`) runs one agent loop, the Claude Code pattern.

The principles. Every decision you make should pass these:

- **The model is owed its context.** It sees everything the owner has authorized: mail (strangers' mail included, marked), attachments, Drive, calendar, history, memory, and the owner's own health under consent. Never hide, cut or cap what the model reads. Page it, or store it behind a pointer.
- **Judgment belongs to the model; code keeps only fences.** The fences: auth and owner checks; secrets and canaries; egress; schema; medication dosing; cards for payments, credentials, deletion, standing grants and third-party actions after strangers' content; the owner's own settings; the monthly spend stop and loop breakers; synced health readings never in long-term memory, logs or traces; forget and erase reaching every store. No regex, keyword, threshold or count rule may make a judgment call. If you find one, replace it with model judgment plus a scenario test.
- **No count caps.** Bound work by the spend budget ($15 target, $50 stop per owner per month) and loop breakers, not by "N per day".
- **Sizes come from the active model's spec,** never a fixed constant, so the harness works the same on closed, fine-tuned and open-weight models.
- **Industry standard first:** the Claude Agent SDK and Claude Code harness, Anthropic's agent and context guidance (tool use, prompt caching, context editing, compaction, thinking), then LangGraph, OpenClaw and Hermes. When you adopt a pattern, name its source in the commit.
- **One brain, one writer.** Only `OwnerDO` writes memory, chats and approvals. Workers propose; the brain applies once. Never add a second brain.
- **Intent before I/O,** one retry owner, safe to run twice, never external I/O inside a SQLite transaction.
- **Deep modules, small interfaces; every line earns its place.** No speculative abstractions, no comments that restate code, no ticket numbers in code.
- **Health data is GDPR Art. 9.** No raw health values in logs, traces, fixtures or test data. Use synthetic values.

## 3. How to decide when you're stuck (don't wait, decide)

You will hit questions nobody answered. Do not stop and wait. Use this loop:

1. **Look it up.** Search the rulings, the ADRs, the briefs and the code. Most answers are there.
2. **Check the primary source.** Use the official docs (Anthropic, OpenAI, Cloudflare) or the library source in `node_modules`. Don't trust memory for API details.
3. **Name two or three options.** Pick the one that:
   - gives the model more context and freedom within the fences;
   - is simplest, with the fewest new concepts;
   - matches how Claude Code and the Agent SDK do it;
   - is reversible.
4. **Write the decision down** in your PR's "Decisions" section: the question, the options, your choice, why, and the source. The owner reviews these later. A clear decision that's wrong is cheap to fix; a stalled lane is not.
5. **Stop only for the off-limits list** in section 5. Anything else, decide and continue.

If a decision would change a released contract (app.v1 and anything installed apps read), make it additive only: add fields, never remove, rename or retype them.

## 4. How to work

- **Branch** from `origin/claude/rebuild-integration`, named `<account>/<brief>`, for example `ark/b11-runspec`. Keep current by merging integration in, not rebasing.
- **Push often.** Open a draft PR into `claude/rebuild-integration` early, and keep its description current:
  - what is done;
  - decisions;
  - test evidence;
  - what's left.
  That PR is how the owner and the main session follow you.
- **Test first** (TDD). Before claiming a fix, watch the test fail on the old code. Every tool schema needs a valid and invalid test pair. Agent-loop changes need a trace assertion.
- **Gates before each push:**
  - `git diff --check`;
  - `npx -y pnpm@10.34.4 -r typecheck`;
  - the affected tests;
  - `npx -y pnpm@10.34.4 verify:guards`.
- **Before marking a PR ready:** run `npx -y pnpm@10.34.4 verify`, the full wall, at the exact SHA. Record PASS, FAIL, NOT RUN and UNAVAILABLE separately. Classify every failure as in-branch, introduced, pre-existing or flaky. pgTAP is unavailable on macOS, and Supabase needs Docker.
- **Hot files** (`channels/owner-do.ts`, `channels/owner-turn.ts`, `channels/approvals.ts`, `llm/provider.ts`):
  - The size guard is shrink-only.
  - Put new logic in new leaf modules, and keep hot-file hunks at zero or fewer net lines.
  - Lane B (the main loop) is finishing the ONE_LOOP switch removal and the day-card cut. Check before touching a hot-file region: `git grep -nE "env\.ONE_LOOP" origin/claude/rebuild-integration -- packages/runtime/src` should return nothing.
  - Until then, build leaf modules, contracts and tests, and keep your hot-file edits for last.
  - The region map in HARNESS_BRIEFS section 1 says who owns which region. Two accounts never edit the same region at once.
- **Lessons learned the hard way:**
  - Use `git -C <absolute path>`.
  - Never `git add -A`; add named paths.
  - `ls` before writing a test file, so you don't overwrite one.
  - Don't edit or merge in a worktree while its `verify` is running.
  - Pin clocks in tests; never read the real clock.
  - Copy SHAs from `git rev-parse`.

## 5. Never, without the owner's explicit go

- Deploys, or applying migrations to any shared database.
- Wrangler or switch changes taking effect. Writing them in a commit is fine; call them out.
- Merging into `beta-mvp` or `main`. You may merge integration into your own branch, and you open PRs into integration.
- Cloud changes: secrets, DNS, buckets, queues.
- Force-pushing shared branches, deleting user data, `--no-verify`, weakening a guard or a test assertion to make it pass.
- Putting credentials or real health values in prompts, logs, fixtures or commits.

## 6. Assignments

| Account | Briefs, in order | Notes |
|---|---|---|
| **Ark** | B11 RunSpec → B15 one tool catalogue | B11 first: every other brief builds on the run spec. B15 does not widen the catalogue on live runs until its gates pass: B33 recipient binding, B34 health consent, EcoFresh's security review, and the loader on in production. |
| **Ansh** | B13 context ceilings and compaction → B12 tool results across turns → B14 thinking and effort | All three edit owner-turn's `complete()` region, so one account does them in order. B13 also covers CONTEXT_SWEEP N1, N2, N4, N5, N7, N8, N11, N12 and N38 (ruling 5: about 120k history now, 200k after a cost check, an 8–10k summary, clear before summarising). B12 is option 3 (ruling 4). B14 is ruled. |
| **EcoFresh** | B10 behaviour prompt rewrite; then the independent security review of B15 (and of B12's clearing and taint recompute) | B10 only touches `prompt/**`, so it can start now. Remove fixed counts and recipes; express intent and evaluate it, including health forwardness (ruling 8). The reviewer must not have written the code under review. |

If you finish, take the next unowned item from CONTEXT_SWEEP that fits your area, and say so in your PR.

## 7. When you report

In your PR, and in a message to the owner if asked, give:

- what's done, with SHAs;
- your decisions and their sources;
- the gate results at the exact SHA;
- what's left and what's blocked.

Say what you verified and what you inferred. Never claim something works without observed proof.
