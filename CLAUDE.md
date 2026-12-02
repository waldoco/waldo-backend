# waldo-backend — repository instructions

## Build direction

Read `.claude/rules/INDEX.md`, `AGENTS.md`, [the build direction of 21 October 2026](docs/planning/BUILD_DIRECTION_2026-10-21.md) and `docs/foundation/NEXT-SESSION-PLAN.md`. The build direction records the owner's product and architecture decisions and the wave order, and it wins over the September build plan and the pinned Brain launch contract where they conflict, until that contract is amended. Accepted ADRs and released contracts still bind their exact seams; amend them through review when a wave needs to change them. Current source and tests determine actual capability, not roadmap prose.

The one-loop rebuild rulings of 29 November 2026 ([docs/planning/REBUILD_RULINGS_2026-11-29.md](docs/planning/REBUILD_RULINGS_2026-11-29.md)) win over the build direction where they conflict. Read them before any runtime, data or app-contract work: one brain run per owner with long work in task workers or Workflows while the owner keeps chatting; facts and timers the model judges, fences only; no code choosing what a run sees; one tool catalogue; the self-revising life model on the existing claims and constellation tables; Form as one curve with Weight beside it; Queues ingress and the Cloudflare feature set listed there. Later sections of that file supersede earlier ones. Progress is tracked in [docs/planning/REBUILD_CHECKLIST_2026-11-29.md](docs/planning/REBUILD_CHECKLIST_2026-11-29.md): find your stream's items there and tick them in the same commit as the work.

Planning text never authorizes runtime execution, cloud mutation, dependency changes, source deletion, merge, or deployment. Start implementation only under a bounded user task and owning issue.

## Stable constraints

- **Freedom first** (owner rulings, 29 November and 1 December 2026). Waldo's model gets the freedom a frontier agent harness gives its model (Claude Code, Claude Duet, OpenClaw, Hermes): every tool on every run, full context, the ability to research, browse, delegate to workers, set its own timers and act on the owner's own things. Judgment belongs to the model: code never decides what a run sees, whether Waldo speaks, what is relevant or what to remember.
- **Fences are a closed list.** Code may refuse deterministically only for: auth, signatures and owner checks; credentials, secrets and canaries (never in prompts, logs, fixtures or payloads); a card before a send to another person that Waldo starts itself or that runs while the model's malicious-intent flag is up (a send the owner asked for in their own words goes without one, 8 November ruling), and before anything that moves money, deletes, or uses a credential; recipient binding; medication dosing; the crisis line; spend and loop backstops; schema validation; the owner's consent to process their health (one owner-level switch) and the owner's own when-and-where-to-speak settings; the model's own malicious-intent flag on a stranger's content. Any other fence, cap, filter, toggle, threshold or gate needs a written owner ruling. A review (security review included) may flag a risk; it does not add a fence on its own. When you find code making a judgment call or gating outside this list, remove it or move it to the model with a scenario test.
- **Settings never make Waldo dumb.** Every owner setting defaults on. A setting changes when and where Waldo speaks, never whether it thinks, wakes, explores or learns.
- **Waldo gets to know the owner.** It explores the owner's connected life on its own (mail and its history, newsletters and what the owner stars or reads, calendar, health, files, meetings, every connector), builds the life model and the memory files, and asks the owner to confirm what it infers. A silent run still learns.
- **One brain.** The per-owner `OwnerDO` is the only authority root and the only writer of memory, chats and approvals. Long, parallel or untrusted work goes to short-lived task workers that return results or proposals for the brain to apply once; they hold no memory, send or approve tools. Do not reintroduce a competing brain (the second brain was deleted in B-1, October 2026). The live loop is `runToolLoop` (`packages/runtime/src/conversation/tool-loop.ts`), run through `createOwnerResponder` (`packages/runtime/src/channels/owner-turn.ts`) inside `OwnerDO`, for the owner's messages and every run Waldo starts; task workers run the same loop (`packages/runtime/src/tasks/worker-loop.ts`). Tools beyond the core list are reached through `find_tools` and `use_tool` (`packages/runtime/src/tools/loader.ts`), with every per-call check intact.
- **What a run sees.** A fixed cached base; the standing files (goals, Waldo's notes, the life model summary, memory files, the told-today record, time and zone); every new event since the last run, unfiltered (paged when long, never dropped); and an inventory of what exists with the tool that reads it. The model fetches the rest. Reach-out is facts and timers the model judges. No relevance scoring, per-path send rules or daily caps. Keep the intent-before-I/O effect path; a new adapter does not become canonical authority.
- **One tool catalogue for every run.** Authority is checked on each call, not by hiding tools. Grants are owner, resource, parameter, time and budget scoped, revocable, and rechecked before dispatch or resume.
- **One life model per owner** (profile, people, projects and open loops, spots, constellation, health across body and mind), written only by the brain from worker proposals. Waldo may revise, re-date or retire its own entries; every revision keeps its history; the owner's correction wins over Waldo's inference. Memory files are on; forget reaches them later (owner ruling, 1 December 2026).
- **Health.** Health-aware planning from wearables (HealthKit, Health Connect, WHOOP, Oura), with a one-tap check-in for owners without one, is the launch wedge. The owner's health data (readings, scores, curves, history, and what the owner says about their health) reaches the model and the owner's own channels end to end, and stays in conversation context (transcript, compaction summaries, offloaded results, carried rounds, approved-call facts). Memory files and the life model may hold health facts and Waldo's reads, numbers included; synced series are read live from the Supabase health plane rather than mirrored. Health never goes to logs or metric labels, and never to another person unless the owner asks to share that item. Missing or withdrawn health is never invented. ADR-0081 and ADR-0082 apply as amended by `docs/app/HEALTH_PLANE_AMENDMENT.md`; health history beyond 90 days needs the owner's consent, stated in that amendment first.
- **Give the model everything the task needs:** full mail bodies, long threads, attachments, real names and addresses within the owner's account. Never blanket-redact, drop or cut for size; page or offload instead. Conversation bodies and their storage are documented in the owning contract, not held for an ADR. Memory is correctable context, not permission.
- **Traces and logs.** Staging Langfuse captures model text for opted-in testers (owner ruling, 10 October 2026); production never captures text (enforced in code). Operational logs carry codes and ids, never message text, health values or credentials; the one exception is staging WhatsApp debug (owner ruling, 18 October 2026, `WHATSAPP_DEBUG_LOG`), which goes before production. Provider requests must not ask the provider to retain data.
- Global-first. Market rails (UPI hand-off, Swiggy, local-language voice) are per-market adapters, never assumptions in core code.
- The app is the primary presence (onboarding, health sync, approvals, "What Waldo knows"). Chat on iMessage, WhatsApp and inbound email follows the same authority; Telegram is a test channel being retired. Build no feature for one surface only.
- Preserve intent-before-I/O, frozen intent/digests, keyed reconciliation, one retry owner, bounded work, cancellation fencing and honest terminal ambiguity. Never run external I/O inside the owning SQLite transaction.
- Activity, Evidence, Verification, Acceptance and Outcome/OpenLoop closure remain distinct.
- A Trusted Relationship does not share memory or authority. Each owner independently admits, approves, executes and accepts its side of a signed, minimal coordination exchange.
- Protected voice assets are reviewed source material, not authority to claim actions. Personality cannot override receipts, uncertainty or the owner's preferences.
- Released contracts keep their semantics; changes are additive.
- Informational conversation needs no Mission/Outcome ceremony; consequential work uses canonical admission/effects/closure.
- Never infer shipped capability or competitor parity from plans, schema counts, local fakes or model claims.

## Repository responsibilities

`packages/contracts` owns public DTOs, schemas, manifests and fixtures; `packages/runtime` owns runtime, persistence and adapters; `supabase` holds backend-controlled migrations/health data-plane work; `scripts/guards` enforces architecture boundaries. No mobile or marketing implementation belongs here.

Use `docs/README.md` for retained reference material. The October build direction, accepted ADRs, released contracts, and current source/tests own live implementation constraints. The September personal-agent build plan is historical where the build direction differs. Old planning snapshots, handoffs, PR descriptions, and Linear/HEY identifiers are historical unless fresh evidence confirms otherwise.

## Working discipline

Finish before starting: a lane completes its list in order; new items come only from an owner ruling, and the orchestrator adds an item mid-stream only when it removes a restriction. Inspect fresh source and Git state; preserve unrelated work. Name the problem, files, canonical writer, tests and rollback before a change. Tests prove behaviour a user sees: failing test first, scenario tests through the real loop. Do not add gates, tests or reviews for hypothetical edge cases, and do not hold a merge for nits. Keep schema, migration and `OwnerDO` writers coordinated.

Runtime cleanup is not a blanket delete: inventory imports, dynamic callers, build entries, tests, deployed routes/jobs/bindings and retained migration history, and keep a rollback.

## Commands

```bash
git diff --check
npx -y pnpm@10.34.4 verify:guards
# Required full wall for runtime/contracts/integration changes:
npx -y pnpm@10.34.4 verify
```

Use the locked repository environment and actual script definitions. Record PASS, FAIL, NOT RUN and UNAVAILABLE separately at an exact SHA. Do not use `--no-verify`, weaken guards to fit documentation, or describe source-only inspection as tests. External credentials, staging/production mutations and deployment require separate explicit authority.
