# Orchestrator handover, 2 December 2026

This file is for the next Claude account or session that takes over orchestrating Waldo's one-loop rebuild. It supersedes the [1 December handover](ORCHESTRATOR_HANDOVER_2026-12-01.md), whose memory map and working method still apply.

Read in this order:
1. `CLAUDE.md`
2. [The rebuild rulings](REBUILD_RULINGS_2026-11-29.md)
3. This file
4. The Linear ledger

Written at integration `9fffe0622`, with staging on deploy 5.

## Where things stand

**Staging runs deploy 5.** It is live and the smoke passed:
- `beta-mvp` is `7bdea9dd0` (#2363), the same code as integration `1fe335014`.
- The Worker is `37ce39c8`, deployed at 13:47Z on 1 December.
- Migration `20261201050000_waldo_admin_check.sql` was applied first.
- Rollback: Worker `fa891b09`.

**What deploy 5 carries:**
- one loop for every run, and one tool catalogue with `find_tools`;
- full context with nothing cut, compaction on every surface, and the hour-long cache;
- memory files on;
- the life model, with numbers allowed and `join_life_model` available at any time;
- constellation fields for the app (#2355);
- full health reads, with every changed day as a fact;
- settings that hold only the message, quiet hours included;
- the model's malicious-intent flag in place of taint (#2362);
- the sign-up run: the app's `POST /app/v1/onboarding/actions {action:'start'}` starts the first loop run with a standing "know the owner" goal (#2356);
- every loop run in Langfuse.

**Merged since deploy 5, for deploy 6** (integration `9fffe0622`):
- #2364: `nightly` no longer stops memory upkeep.
- #2366: flag follow-ups. A retried run keeps the flag, task workers can flag, and a forget or cancel-all that Waldo starts gets a card.
- #2367: the lean path is retired.
- #2365, #2368, #2369, #2370, #2372, #2374: test fixes, mostly baseline-window timing and pins of removed fences. The scenarios config went from 31 failures to 3.
- #2371: task paths no longer cut health numbers; charts and the Home card may carry them.
- #2373: health may go to another person. An owner-asked send needs no card; a send Waldo starts gets a card.
- #2375: memory rules let Waldo keep its own health reads with numbers, and the last prompt cages are gone.

**Deploy 6** needs the owner's go typed in D's chat. D's procedure is in the ledger. No migration is known to be pending for deploy 6, but D checks `git diff --name-only --diff-filter=A beta-mvp...integration -- supabase/migrations` first.

## Lanes and what each one has left

The lanes are desktop sessions on the owner's Mac. If they can't be resumed from a new account, start one fresh session per row and give it the row, `CLAUDE.md` and this file. Each lane was told to push its work and open a handover PR before the limit, so check open PRs into `claude/rebuild-integration` first.

| Lane | Session | Open items |
|---|---|---|
| B: loop | `local_39e21389-5dab-4290-a010-7093758c8302` | 1. **Approval-resume checkpoint.** When the owner approves a card, the run that raised it carries on with its context; scenario test first. 2. **`owner-turn.ts:655` `source_ref` gate.** Keep only a check that a ref was really seen, on every run; remove the gating on run type and the wakes switch. Fixes the nightly-eval-wake scenario. 3. Receipts check (#2106). 4. Steering mid-run. |
| A: data and memory | `local_c38d5c56-d2ad-4023-9147-e9840df2b6d1` | **Item 4.** Runs that read outside content see the owner's health claims. Delete `FENCED_AREAS`, `BODY_PATTERN_RULE`'s ban on outside rows and numbers, the dead `briefEgress` check, and the number bans in `claims.ts`. |
| C: output and app | `local_965999a3-8999-4246-bde7-68bd7b8aaf30` | **The settings ruling.** `set_proactivity` and changes to quiet hours or other when-and-where settings go with no card only when the owner asked in their own words. When Waldo started the change, or the run is flagged, they need a card. Fixes the scenario where an untrusted page asks to silence quiet hours. Held drafts: #2318, #2319 (needs the owner's consent copy), #2320. |
| Tools | `local_02a37a2a-446e-47a3-863c-b29cc6e8ef0d` | 1. `claude/health-own-calendar-docs`: `draft_document` passes health, and the calendar title check goes. 2. The health-trigger leftovers. 3. The `scribe-redos` timing test: measure independent of load; never just raise the threshold. 4. `claude/prod-tool-loader`: production on harness. Merge to integration; it takes effect only at the production go. Then delete the loader's `off` path and the hand-picked lists (`OUTSIDE_TEXT_JOB_TOOLS` and the rest) once production has run on harness. |
| Context | `local_daf2bb17-d7de-44a6-8cc3-9079a33aabb8` | Remove the number bans in onboarding/summary, health-intake, weekly-review and onboarding findings. Diagnosis: a condition the owner states is kept, dated and marked as theirs; Waldo never writes its own inferred diagnosis as fact. Government and insurance ids stay out. Run the full suite at the head before merging. |
| D: merges and deploys | `local_87e77d4c-67df-4bb3-979b-a85e9486ec4e` | Deploy 6 on the owner's go. Smoke at the exact SHA, including a composed owner turn served by Sonnet. Then a day of cost per owner from Langfuse; the history budget is now 120k tokens. |
| Suyash: the app | app repo | Send `start` right after sign-in (app#323). Build on the new constellation fields. Remove the dead "nightly" toggle. Handle push. |

## Rulings made on 1–2 December (beyond CLAUDE.md)

- **Cards:**
  - a send to another person that Waldo starts;
  - any send in a flagged run;
  - money;
  - a deletion that can't be undone (a forget, a cancel-all) that Waldo starts;
  - credentials.

  A single cancel, or any other undoable change to the owner's own things, goes with a receipt and an undo. Anything the owner asks for in their own words needs no card.
- **Medicine:** medicine writes stay keyed on the outside mark, as part of the dosing fence.
- **Health to other people:** health may go to another person, and documents and calendar titles may carry it. The card rules decide. Logs, audit, R2 and the outbox record never carry it.
- **Settings:** the owner's when-and-where settings change only on the owner's own words, or through a card. A stranger's text can't change them.
- **Home cards** may show body numbers. The owner can reverse this.
- **Tests:** a test that pins a removed fence is rewritten to assert the ruling, never deleted. Tests that hit the baseline window (UTC 07:30–08:30, 13:00–14:00, 21:00–22:00) use `skipBaselines` or pin `Date`.
- **Owner-ingress config:** every lane runs it as well as the main config, because the flag's red was hidden there.

## Waiting on the owner

- **Deploys:** the go for deploy 6, in D's chat. The production go comes later, after D checks the directory secrets and applies the same migration first.
- **Other people's health:** whether Waldo's memory may keep health about other people that the owner shares ("my dad has diabetes"). Today it is kept out.
- **Consent:** copy for #2319; wording for keeping health past 90 days; whether withdrawing consent scrubs conversation text.
- **Accounts and settings:** EAS and the APNs key, and the WhatsApp payment method (HEY-411, HEY-412); the Supabase redirect allowlist for console Google sign-in.
- **Onboarding re-run:** one `start` on the owner's own account to re-run onboarding. Then a fresh-account end-to-end run (HEY-314).

## Where to read more

- **Linear ledger:** https://linear.app/heywaldo/document/rebuild-ledger-one-loop-bdbc55604b81 (the live state and the deploy checklist).
- **Harness anatomy:** https://claude.ai/artifact/Y1Xi8jDDvMCvpJZrAWs2tk (loop, scorecard, what code no longer decides).
- **Before and after:** https://claude.ai/artifact/3BWsCuChVhmbw25YVwFiH7 (what changed, and how the app builds on it). It is private, so the owner shares it.
- **Memory on this Mac:** `~/.claude/projects/-Users-shivanshfulper-Developer-Pin4sf-waldo-backend/memory/MEMORY.md`, starting at the "Orchestrator handover" line.

## Update, 2 December, about 06:40Z

This section supersedes the lane table above wherever they differ.

**Staging:**
- Deploy 6 is live: `beta-mvp` `9eac446b0`, Worker `e3c70410`. Rollback is `37ce39c8`.
- Deploy 7 is rolling out: `beta-mvp` `04a8fdbcb` (#2388), which is integration `2c855d66d`. It carries:
  - #2378: the number bans are gone; a condition the owner names is kept as theirs.
  - #2380: documents and calendar titles carry health.
  - #2382: the code-chosen health trigger is retired.
  - #2383: approval resume.
  - #2384 and #2386: speak-settings changes need the owner's words or a card.
  - #2385: test fixes.
  - #2387: the `source_ref` gate is removed.

**Lanes:**
- **B** finished its queue: the flag, its follow-ups, approval resume and the `source_ref` gate. It is now removing the switch that gates `open_loop` on job menus (`owner-turn` `jobTools`, `modelSetWakes`).
- **C** has the standing goal for every owner in flight (commit `0d96e0b34`). The goal is seeded into Waldo's notes on any loop run where it's missing, and is written as principles, not cases:
  - notice what needs the person;
  - decide what to read and how far back;
  - set your own check-backs;
  - question "nothing to do";
  - learn on every run, silent ones included.

  It answers the gap the owner showed with Claude Duet. Judge it on many real traces, never on that one example.
- **Context** finished its queue.
- **Tools** handed over. **#2381** is the production loader, and its body also lists `HEALTH_ACTIONS` retirement (that switch hides the health-protocols skill) and the scribe-redos timing test.
- **A** handed over **#2377**: runs that read outside content see health claims, and the `claims.ts` number bans.

**Still waiting on the owner:**
- the production go;
- whether memory may keep other people's health that the owner shares;
- consent copy for #2319 and the 90-day wording;
- EAS/APNs and the WhatsApp payment method;
- closing superseded drafts #2194 and #2116.

**Updated explainers:**
- [harness anatomy](https://claude.ai/artifact/Y1Xi8jDDvMCvpJZrAWs2tk), version 3
- [before and after](https://claude.ai/artifact/3BWsCuChVhmbw25YVwFiH7), version 2

## Open restrictions for the next account (2 December)

The [harness reading guide](HARNESS_READING_GUIDE_2026-12-02.md) (#2392) audits where code still decides for the model. The owner chose to leave these for the next account rather than route them now. None has an owner yet.

1. **Earlier outside results dropped.** `packages/runtime/src/channels/owner-turn.ts` (`EXTERNAL_DATA_MAX_BYTES = 32_768`, `admitsExternal`) drops a carried tool result from outside content when it is over 32 KB or the sanitiser would change it, so the next turn loses what the model already read. Fix: carry it, paged or offloaded, never dropped. Needs a scenario test through the real loop.
2. **Tool output cut with no offload.** `conversation/tool-loop.ts` `capToolOutput` cuts at 16,000 characters when no offload store is present, and the tail cannot be fetched. Check which runs lack the store; page or offload instead.
3. **Worker checkpoint cuts.** `tasks/worker-loop.ts` `NOTE_MAX` (4,000) and `TOOL_OUTPUT_MAX` (32,768) cut what a resumed worker sees. Check whether a resume loses content it needs.
4. **Quest count cap.** `onboarding/goal.ts` caps how many quests exist. Check it against the closed fence list; remove it if it is not a backstop.

5. **`MODEL_SET_WAKES` switch.** #2391 removed its hold on the `open_loop` menu; the switch itself remains. Off (production's default in `wrangler.jsonc`), a run Waldo starts cannot leave itself a follow-up with no mail behind it (`owner-do.ts` `loopHandlers`, `owner-turn.ts` `waldoOwnFollowUp`, `loops.ts` self-loops, `hooks/registry.ts`). Retire it so self-set follow-ups are always on, keeping the 48-a-day backstop. B's item; the owner chose to leave it for the next account.
6. **Still in drafts:** `HEALTH_ACTIONS` retirement and production on the harness tool list (#2381); outside-content runs and the `claims.ts` number bans (#2377). None restricts staging today, where the switches are on; all of them restrict production until they land.

The backstops (120 s turn, 14 min alarm, 200 task rounds, 48 self-set timers a day) are on the fence list and stay.
