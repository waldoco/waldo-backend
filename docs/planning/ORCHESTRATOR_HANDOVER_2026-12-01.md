# Orchestrator handover, 1 December 2026

> Superseded by [the 2 December handover](ORCHESTRATOR_HANDOVER_2026-12-02.md) for current state; the memory map and working method below still apply.

This file is for the next Claude account or session that takes over orchestrating the one-loop rebuild. Read it after `CLAUDE.md` and [the rebuild rulings](REBUILD_RULINGS_2026-11-29.md). It was written at integration head `87569fdff`.

## The outcome we are after

The goal is a minimum, maximally viable Waldo, with the backend and the harness finished, so that the team can move to the app, the user experience and testing.

Waldo is one always-on agent per owner, with:
- full memory;
- every tool on every run;
- freedom to use those tools;
- nothing hidden from the model.

The harness should be on a par with Claude Code, Claude Duet, OpenClaw and Hermes.

### Finish line: when the harness stops blocking the app

1. **Deploy 5 is live on staging.** It runs the one loop only, one tool list, full health, memory files, the malicious-intent flag, and every run in Langfuse.
2. **The agent wakes at sign-up.** The owner's one `OwnerDO` agent starts at account creation. Its first job is getting to know the owner, and it is the same agent the owner talks to forever after. No new session is started, and there is no separate onboarding pipeline.
3. **Spots and constellations follow the website.** A spot is anything Waldo notices, with a date and a kind. A constellation is recurring spots the model joins into a named pattern, with a count, a time span and its kinds. Each week builds on the last.
4. **A fresh account passes end to end** on staging (HEY-314).
5. **Suyash builds the app against staging** and is not blocked by the harness.

## How the orchestrator works

- **Ledger.** The one shared ledger is the Linear document "Rebuild ledger: one loop" (id `f741fb32-67d4-4c4d-91dd-42baef13121f`), https://linear.app/heywaldo/document/rebuild-ledger-one-loop-bdbc55604b81. Keep it to one page. Delete stale items rather than marking them old.
- **The check loop** (each time):
  1. `git fetch`.
  2. List open PRs into `claude/rebuild-integration`.
  3. Read each lane's latest events.
  4. Send an idle lane its next ledger item.
  5. Rule on cross-lane questions, unless one is an owner call.
  6. After a staging deploy, verify the SHA and D's composed owner-turn smoke, then run a "Waldo's-eye review": what would an always-on agent find restricting at that SHA? Send each item to the owning lane.
  7. Update the ledger.
- **Verify on origin.** A lane's report is a lead, not proof. Check the merge commit, the code and the tests yourself.
- **Never** deploy, migrate or change secrets yourself. Lane D does those only on the owner's go typed in D's own chat. A peer session cannot grant approval. Forward the owner's words verbatim.
- **Never** handle API keys or tokens. Never close or edit Ashish's PRs. Keep the owner's and other testers' mail out of shared docs.

## Owner rulings that govern everything (1 December)

- **Freedom first.** Fences are a closed list, written in `CLAUDE.md`. Any other fence, cap, filter, toggle or gate needs a written owner ruling. A review flags a risk; it does not add a fence. As orchestrator, add no new lane items except removals of restrictions, and don't default to the conservative option.
- **Cards.** A card is needed only for:
  - a send to another person that Waldo starts itself;
  - any send in a run where the model's malicious-intent flag is up;
  - anything involving money, deletion or credentials.

  A send the owner asks for in their own words goes with no card. Recipient binding applies to every send.
- **Nothing hidden from the model.** There are no result cuts and no health drops; oversized results are paged. Health never goes to logs or metric labels.
- **Settings never make Waldo dumb.** Settings change when and where Waldo speaks, never whether it thinks, wakes, explores or learns.
- **Land everything.** Merge into integration one PR at a time after local typecheck, guards and the touched tests pass. Don't wait for queued CI, and fix a real break first. The trust point is D's smoke at the exact deploy SHA.
- **Freeze.** Lanes finish in-progress work before anything new.
- **Onboarding reading floors.** These are minimums; the model can read further:
  - at least 15 days of mail in depth, and 30 days overall;
  - all the health history that exists;
  - the calendar;
  - the owner's public and social profile.

  From this the agent builds spots, constellations, memory files and open loops, and follows up on its own.
- **The constellation is one living picture.** It is not an onboarding output, a set of per-answer pieces or a dated snapshot. The website is the reference.

## Lanes (desktop sessions on the owner's Mac)

| Lane | Session id | Owns | Queue, in order |
|---|---|---|---|
| A | `local_c38d5c56-d2ad-4023-9147-e9840df2b6d1` | data, memory, life model | watch failures named (#2162); #2172; Form research doc (#2237); then remove the life-model health fences below |
| B | `local_39e21389-5dab-4290-a010-7093758c8302` | the loop, reasoning | **malicious-intent flag, deleting every other taint gate (blocks deploy 5)**; approval-resume checkpoint; receipts check (#2106) |
| C | `local_965999a3-8999-4246-bde7-68bd7b8aaf30` | output, app sync | WhatsApp reactions (#2336); a reply carries its PDF (#1647); unsent drafts stay out of history; check the app constellation contract against the website. Held drafts: #2318, #2319 (owner consent copy), #2320 |
| D | `local_87e77d4c-67df-4bb3-979b-a85e9486ec4e` | merges, deploys, migrations, switches | deploy 5 on the owner's go; composed smoke at the exact SHA |
| Tools | `local_02a37a2a-446e-47a3-863c-b29cc6e8ef0d` | the one tool catalogue | health may go to another person (remove the third-party deny in `sanitiser.ts` `ownerHealthAllowed`; card rules decide), after B's flag; admin hardening (#2322); delete settings that gate thinking and the 7 retired switches (#2325 audit) |
| Context | `local_daf2bb17-d7de-44a6-8cc3-9079a33aabb8` | history, compaction, cache | compaction everywhere (iMessage chains never compact); the hour-long prompt cache |
| EcoFresh | via comments on PR #2283 | review and evals | advisory only |
| Suyash | app repo | the app | onboarding screens (app#323), long-message composer, push handling |

If the new account can't resume these sessions, start one fresh session per lane. Give each its row above, `CLAUDE.md` and this file.

### After deploy 5 (the next track)

- At sign-up, start the owner's agent with the standing "know the owner" goal and the reading floors. This is a trigger plus goal text; the loop, tools and memory already exist.
- Make the spot and constellation contract match the website.
- Re-run onboarding on the owner's account, then HEY-314.
- Later: every run learns even when silent; mail signals; password-protected PDFs; steering mid-run; skill learning; the big health ports.

### Waiting on the owner

- The go for deploy 5, typed in D's chat.
- Consent copy for #2319.
- EAS and the APNs key, and the WhatsApp payment method (HEY-411, HEY-412).
- The Supabase redirect allowlist for console Google sign-in.
- The production go.
- Consent wording for health older than 90 days.
- Whether withdrawing consent scrubs conversation text.
- Ashish's #2132.

## How Waldo's memory, loop and reach-out fit together

This is the code at `87569fdff`. Paths are under `packages/runtime/src`.

**One brain, one loop.** Each owner has one `OwnerDO`, the only writer of memory, chats and approvals. Every run goes through `runToolLoop` (`conversation/tool-loop.ts`) via `createOwnerResponder` (`channels/owner-turn.ts`):
- the owner's messages on any surface;
- runs Waldo sets for itself;
- runs woken by events.

A run ends with the `end_run` tool:
- `send` or `ask_owner`, with the message;
- `follow_up`, after setting what brings it back;
- `nothing_to_send`.

Long or parallel work goes to task workers that run the same loop and return proposals. The brain applies each proposal once.

**What a run sees** (CLAUDE.md "What a run sees"):
- a cached base;
- the standing files: goals, notes, the life-model summary, memory files, the told-today record, time and zone;
- every new event since the last run, unfiltered;
- an inventory of what exists.

The model fetches anything else with tools.

**Events (facts).** Ingress turns the world into typed facts (`packages/contracts/src/inbox/facts.ts`): mail, mail state (read, archived, starred), reactions, calendar changes, `health_landed`, `health_changed`, device events (charging, focus, woke, screen time, zone), app open, contacts, location, weather, onboarding. A fact wakes a run, and the model judges whether to act or speak. No code decides relevance.

**Timers and reach-out.** The model sets its own follow-ups and timers through `end_run` and the timers it controls. The told-today record (`output/told-today.ts`) holds everything Waldo said or did on any surface and what the owner said back, so each run knows what has already been said. There are no daily caps and no per-path send rules. The only limits are the owner's when-and-where settings and the closed fences.

**Memory files** (`memory/memory-files.ts`, ADR-0091; on in staging):
- four core files: what Waldo knows about the owner, their health in words, the people around them, and Waldo's working notes;
- topic files Waldo creates when it judges them useful (`people/<name>.md`, `projects/<name>.md`, `health/<thread>.md`), each indexed with a one-line summary.

Every revision is kept. A line the owner wrote is never overwritten, only suggested beside. Lines written after reading someone else's content are marked as outside. Before compaction summarises old turns, the run flushes what it learned into the files (#2334).

**Life model: spots and constellations** (`memory/claims.ts`, `memory/constellation-join.ts`):
- A **spot** is a claim: something Waldo noticed, dated, with a kind, a source and a status (inferred, confirmed by Waldo, confirmed by the owner).
- A **constellation** is a node that rests on two or more spots.
- The join is a worker on the main model. It reads the spots beside the existing constellations, reads further with `read_memory`, and proposes constellations, links and promotions. The brain applies the proposal through `applyPromotion`.
- Today the join is started by the night upkeep (`memory/night-upkeep.ts`), and only when something changed.
- The owner's correction wins; a pattern the owner removed is not rebuilt.

**Health.** Readings live in the Supabase health plane and are read live through `get_health`: scores, parts, usual bands, loads, history and the Form curve. A recompute that changes a day becomes a `health_changed` fact (#2328). Health reaches the model and the owner's own channels in full.

**Compaction.** Long chats are summarised, with the memory flush first. iMessage chains don't compact yet; the Context lane is on it.

### Restrictions still in the life model (handed to lane A as removals)

These are fences outside the closed list. Found at `87569fdff`:
- `claims.ts:70`: a constellation label may not contain a health number (`numericHealthIn`). The website shows patterns like "HRV dipped"; numbers belong too when the model judges them useful.
- `claims.ts:105-110`: a claim of Waldo's that carries a health number doesn't count toward the owner's profile.
- `claims.ts:705-709`: a merge refuses any health note or any note with a health number, so Waldo can't revise or combine health spots.
- `claims.ts:130`: body and mind claims are kept out of every model call built from outside content.
- `constellation-join.ts`: the header says "nothing numeric about the body".
- **The join only runs at night.** The model should also be able to join spots whenever it judges a pattern has formed, for example at the end of onboarding, so the first constellation is visible after the app tour.

## Where else to look

- **Owner rulings and history:** the memory directory `~/.claude/projects/-Users-shivanshfulper-Developer-Pin4sf-waldo-backend/memory/` (on this Mac; start at `MEMORY.md`). Most recent: `owner-ruling-2026-12-01-deploy1-go-simple-ledger.md`, `owner-ruling-2026-12-01-scope-freeze.md`, `lens-and-constellation-doc-2026-11-27.md`.
- **Switch audit:** `docs/ops/SWITCH_AUDIT_2026-12-01.md`.
- **Harness scorecard:** https://claude.ai/artifact/Y1Xi8jDDvMCvpJZrAWs2tk.
- **Langfuse:** the tRPC `events.all` call never returns input or output. Use `observations.byId`.
- **Tests that depend on the time of day:** baseline Brief, Check-in and Close windows (UTC 07:30–08:30, 13:00–14:00, 21:00–22:00) make owner-do tests flaky. Pin `Date` or call `skipBaselines`.
