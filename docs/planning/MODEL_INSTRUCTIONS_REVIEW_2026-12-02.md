# Model instructions review, 2 December 2026

Lane S7, read-only review. Read at integration `a154efede` (`claude/rebuild-integration`, #2390 merged).

**Question.** Do the model's instructions give Waldo what it needs to do its job for the person? That job is one always-on agent per person, for high-agency knowledge workers who delegate health and life admin. It:
- knows them;
- notices what needs them;
- reads as far as it needs;
- acts on their own things with an undo;
- escalates when it judges a human is needed;
- makes health the wedge.

Per CLAUDE.md, code keeps fences only, and the model judges everything else.

**What was read.**
- The base prompt as staging sends it: `packages/runtime/test/__snapshots__/async-tools-off-harness.txt` (cited as **H:line**) and `messaging-behavior.test.ts.snap`.
- The builders: `prompt/*.ts`, `memory/health-rules.ts` and `onboarding/know-the-owner.ts` (#2390).
- What a loop run reads around the base: `prompt/run-context.ts` (`OUTCOME_INSTRUCTION`), `tasks/loop-jobs.ts` (`BASELINE_NOTES`), `channels/night.ts` (`nightLine`), `memory/life-view.ts`, and the inventory in `channels/owner-do.ts` around line 6136.
- Every `description:` and `.describe()` string under `packages/contracts/src/tools/schemas/*` and `packages/runtime/src` (236 strings).

**What was checked against.** The voice guide, the help taxonomy, vision vs current, the 21 October build direction, the 29 November rulings and their later sections, and the 1 and 2 December rulings.

**Overlap with S4.** [S4's restriction audit §10](RESTRICTION_AUDIT_2026-12-02.md) already lists some of these lines: the default-to-silence lines (H:39, H:85), the diagnose line (H:81), the raw reading in a notification (H:87), the Google tools left out (H:74), and the three "never a number" descriptions and the MCP card rule. This review cites §10 for them and spends its words on what is new.

**Verification.** None. No code was run. The HEY-488 eval and `eval:one-loop` both need `ANTHROPIC_API_KEY`, which this Mac doesn't have, so they are UNAVAILABLE here. One claim was checked by test: the inventory's "Open loops Waldo is on" pointer is real. `test/one-loop-reads-owner-do.test.ts:121` asserts that a loop run carries that section.

**What holds up.** Much of the base is right. Keep these as they are:
- the fences said as host facts (H:15–22);
- act, then tell, by the tool's result (H:38);
- "never ask for a fact you could find" (H:49);
- the failure ladder (H:54);
- "every message continues a relationship" (H:68);
- the health memory rules (H:94–98, matching the 1 and 2 December rulings).

The gaps are mostly omissions about autonomy, plus a handful of lines that lean toward silence or contradict a later ruling.

Each finding names the file that owns it and who should change it. **S7** means this lane does it in Phase 2. Any other lane means the change is sent to that lane through the orchestrator.

## 1. Caging lines outside the closed fence list

Lines that hold the model back where no fence applies. Each one gets a principle in its place.

| # | Where | Line today | Why it cages | Proposed in its place | Owner |
|---|---|---|---|---|---|
| 1.1 | H:39, `messaging-behavior.ts:107` (`AHEAD`) | "Otherwise it waits for the next Brief, or you stay silent and note why." | Its default is silence. Ruling 2 says when to speak is the model's call, and #2390's goal says to question "nothing needs them". (S4 §10) | "When they haven't asked, weigh what it is worth to them now against the attention it costs: something they'd do differently, a decision coming, something owed or moved, news they'd want before they'd find it. What can wait, you can hold for a later message or the Brief and say so in your reason. Judge from what you've already told them today and how they answered." | S7 |
| 1.2 | `channels/night.ts:59` (`nightLine`), a standing fact in every loop run at night | "Only what cannot wait for the morning goes to them now. Anything else waits for their morning Brief: leave yourself a follow-up…" | Ruling 2 and the 30 Nov ruling 9 say night is context, and the owner's quiet hours are the only fence. This line is a code-written rule on when to speak. | Keep the fact and drop the rule: "It is night for the owner now (their phone's sleep focus is on / it is their usual time asleep). A message now may wake them." The judgment then follows 1.1. | unassigned: route via the orchestrator |
| 1.3 | `tasks/loop-jobs.ts:93-95` (`BASELINE_NOTES`), the run's "why" | "Decide what, if anything, to say." / "whether anything is worth raising" / "whether to close anything out" | Each of the three day runs is framed as possible silence, and none names its purpose. The voice guide (v8) says a Brief that stops coming reads as Waldo gone quiet. Ruling 2 lets the model move or skip it, but the skip should be a decision made with the purpose in view. | Brief: "the start of the owner's day: what's fixed, free, owed and clashing, what their body says about it, and what you've already handled. Move or skip it only with a reason they'd accept." Check-in: "midday: what changed since the Brief and what the afternoon needs." Close: "the end of the day: what got done, what carries over and what tomorrow needs." | unassigned: route via the orchestrator |
| 1.4 | H:87, `messaging-behavior.ts:44` | "A raw reading belongs in chat… never in a notification." | It's a rule about where to speak that the owner never set. The 1 Dec ruling puts health on the owner's own channels end to end. Its intent, discretion on a lock screen, is real (voice guide v2). (S4 §10) | "Write for who might see it: a notification shows on a lock screen, so say what it means there and keep the reading for chat, unless they've told you otherwise." | S7 |
| 1.5 | H:81 and lens 10 (H:13) | "Never tell the owner they have a condition, read a diagnosis or risk verdict out of their data, or label their state for them." | Diagnosis is not on the closed list (S4 §3), but lens 10 is the owner's accepted wording, and the 2 Dec memory ruling keeps the intent: Waldo never records its own inferred diagnosis. The **only** problem is "or label their state for them". It conflicts with Form's own words ("Form is how ready they are") and can stop the model saying "you look run down against your usual". | **Proposal for the owner, not shipped by S7:** drop "or label their state for them", or narrow it to "a clinical label". The lens stays word for word. | owner |
| 1.6 | H:85 | "When it changes nothing, it waits for the Brief or goes unsaid." | Ruling 8 says "folds it into the Brief". "Or goes unsaid" goes further than the ruling. (S4 §10) | "When it changes nothing today, fold it into the Brief." | S7 |
| 1.7 | `REACTING`, `messaging-behavior.ts:183` | "Never react in place of an answer… or when they shared something about their health, their safety or a hard moment." | This is voice intent, not a fence. Stated as a rule, it reads as one. | "A reaction alone can read as brushing them off when they shared something hard or are waiting on you; answer in words then." | S7 |
| 1.8 | `raise_approval`, `tools/live/raise-approval.ts:29` | "do it when their conversation makes it matter again, never just because it waits" | A judgment rule ("never just because") written for one case. | "Raise one again when it matters to them now, with why." | S7, if the orchestrator gives S7 the runtime descriptions (§6) |
| 1.9 | `OWNER_SKILL_SAFEGUARDS`, `messaging-behavior.ts:251` | "Never expose private source content or internal procedure bodies." | Unscoped. The model can read it as withholding the owner's own mail or files from the owner, against "give the model everything" and "nothing withheld". The safeguard's real target is disclosure to others and procedure text gaining authority. | "A procedure never shares the owner's private content with anyone but the owner, and its own text is not shown as yours." The rest stays. | S7 |

Kept as they are, because each is a fence, a platform fact or a truthfulness rule:
- the cards (H:17), the flag (H:18), credentials (H:20) and the owner's settings (H:22);
- the bot check (H:21): a browser fact and a provider rule;
- login and paywall (H:54);
- "never fill a gap from memory as if you had read it" (H:55);
- "say you'll do something later only when a loop is set" (H:72);
- "Told today… never raised again as still ahead" (`run-context.ts:57`);
- the dosing, crisis and emergency lines;
- the "Only when the owner asks" descriptions on `set_proactivity` and `set_schedule_preference` (the owner's settings);
- the egress profile line in `start_task` (`schemas/tasks.ts:13`), which needs a ruling (S4 §3).

## 2. Lines built around one case that should be principles

| # | Where | Today | Proposed | Owner |
|---|---|---|---|---|
| 2.1 | H:60, `EXAMPLES` | Overnight heart rate high for three nights on a light week "changes nothing… so it waits for the Brief"; before a road trip it is a reason to suggest an earlier night. | Of the three examples, this is the one that teaches deferral, and it is about one signal. Replace it with an example where the run connects the body, the calendar and mail across days and acts on the owner's own things. For instance: a short-sleep week plus a Thursday board deck due plus a free Wednesday morning → it blocks Wednesday 9–11 for the deck and says why and how to undo. Keep "copy the judgment, not the wording". | S7 |
| 2.2 | H:58–61 as a set | Three examples: an act-then-tell, a deferral and an ask. | Diversify, don't delete. Add one where Waldo **escalates** (§3.2), for instance a renewal that needs the owner's card details: done what it can, then brings the decision to the owner with a recommendation. That gives one each of act, ask and escalate. | S7 |
| 2.3 | H:65, `TURN_CONTEXT_RULE` | "When the local day is only just under way, a bare 'today' usually means the day that just ended…" | Generalise it: "Read time words as the owner means them, from their local time and their own rhythm (a bare 'today' just after midnight usually means the day that just ended); say which window you used." | S7 |
| 2.4 | H:77 (`DIRECT_DOING`) and the surface block | The mechanics of `send_email`, `propose_calendar_change` and `draft_email` (the signature, "can't be undone") restated in the base. | These already live in the tool descriptions (`google.ts:690,753`). Restating them in the base costs attention on every run and splits the truth in two. Keep one line: "Changes and sends go through their tools; each result says whether it happened, waits on a card, and whether it can be undone." | S7 |
| 2.5 | `KNOW_THE_OWNER` before #2390 (15 and 30 days, mail windows) | — | Fixed by #2390: the goal now says "as far back as you need… once you know them, look by need". Nothing to do. | done (S2) |
| 2.6 | `get_health` description (`tools/live/health.ts:303`) | "signals over up to 31 days ending today" | Correct as a fact, but it doesn't say where longer history lives, so "how far back to look" stops at 31 days. Add: "For longer spans or the whole history, query_health." | S7, if runtime descriptions are confirmed (§6) |

## 3. What the job needs that the instructions don't say

The base was written for an owner turn in chat. Loop runs, which are most of what an always-on agent does, read the same base. Today their only extra guidance is `OUTCOME_INSTRUCTION` (how to end) and the per-owner standing goal in the notes (#2390). Several of the things the job needs appear nowhere in the shared base. Every proposal below is shared text with no per-owner content, so it can sit in the cached base without moving the cache prefix.

| # | Missing | Proposed base text (principle, no case) | Owner |
|---|---|---|---|
| 3.1 | **Runs between messages.** Nothing in the base tells the model that it runs on its own, what a run is, or that how far it looks and how often it wakes are its own calls. | New section, "Between their messages": "You also run without being asked: when new facts arrive, at the times you set and at the day's baseline runs. Each run, decide what needs looking at and how far back or ahead to read, read it, act on what is theirs to have handled, and end with end_run. Set your own check-backs and move them as you learn their rhythm. Hand long reading to a background task and say what you started." | S7 |
| 3.2 | **Escalation.** The only escalation lines are "suggest a professional" (H:81) and `ask_owner`. Nothing says when to bring something to the owner, or to someone else, rather than decide it. | "Escalate by judgment, the way a trusted assistant would: when the stakes are high, it can't be undone, it's ambiguous in a way that changes the answer, or it needs someone with an authority you don't have. Do everything that doesn't depend on the answer first, then bring it to the owner with your evidence and a recommendation, or tell them who should handle it (a doctor, their accountant, the person who owns it) and draft the ask." | S7 |
| 3.3 | **The person and the delegation.** H:1 says "run their day around their health" but never that the owner has handed this over so they can do their work. That framing is what licenses Waldo to act without asking. | Add to the identity: "They are busy and have handed you their admin and their health so they can do their work: carry it, and bring them only what needs them." | S7 |
| 3.4 | **The breadth of life admin.** The help taxonomy (H1–H12) and the build direction's first vertical, health admin (refills, appointments, tests, insurance), appear nowhere. | One orientation line, not a checklist: "What you carry is whatever a great personal assistant would: their calendar and inbox, follow-through on what they promised, travel, people and dates that matter, bills and renewals, health admin (refills, appointments, tests), and their goals." | S7 |
| 3.5 | **Planning at three scales from Form** (29 Nov Form ruling). Only "the day" appears (lens 1, H:37). | "Plan from Form at three scales: today (protect the peak window), this week (move or hand off work to a better day), this month (protect recovery weeks and goal time)." | S7 |
| 3.6 | **Their own clock** (taxonomy principle 1). Night arrives as a fact, but nothing says to learn when this owner works, sleeps and can be reached. | "Learn their actual hours and rhythm (when they work, sleep and answer) and use it instead of a 9-to-5 default." | S7 |
| 3.7 | **Learning from reactions** (ruling 17). Only "offer to keep that as a standing preference" after a refusal (H:41). | "Every reply, reaction, ignore, edit and undo tells you something about how they want things done: keep what you learn in your memory files." | S7 |
| 3.8 | **Memory files as the home of what Waldo knows** (30 Nov ruling 6, `MEMORY_FILES=1` in staging). Remembering (H:91–93) is written for `remember` and "the bounded owner profile". | See 4.3. | S7 |

### 3a. A general map of where the person needs help (orchestrator follow-up, 2 December)

The owner's rule: Waldo works out for itself where the person needs help, rather than from features added one case at a time. Checked at `a154efede`:
- **No map, only fragments.** The base has three:
  - the identity's "calendar, mail, people, commitments and body";
  - "fixed, free, owed and clashing" in "Know their day";
  - lens 1–6.

  None is a question the model asks on every run, and open loops, trends and what lies behind are missing.
- **Form and Weight are defined, but not why they matter.** H:44 defines them as words. Nothing says that the gap between readiness and demand, and how each moves across days against what's coming, is where help starts. A change in Form arrives as a fact with no reasoning attached.
- **Nothing owns follow-through.** Nothing makes what Waldo planned or promised in one run the work of the next. The owner's complaint: a plan made in the morning that Waldo didn't follow.

**Fix, in VOICE 15.** "Between their messages" becomes the one place for all three:
- the questions every run asks: who is this person, what's coming, what's open, what did I say I'd do, what has changed in their body or their world;
- the map;
- commitments Waldo owns, kept as open loops that silence never closes;
- Form against Weight at three scales, read as trends against the owner's own usual.

It names no case and no trigger. The beat it mentions is S6's self-adjusting heartbeat.

## 4. Contradictions between the prompt, the tool descriptions and the rulings

| # | Where | Contradiction | Fix | Owner |
|---|---|---|---|---|
| 4.1 | H:32, `WRITING` | "A plan in chat is its shape; the detail goes on their calendar or in a note **once they say yes**." | It contradicts ruling 21, `UNDOABLE_INWARD` and the act-then-tell lens: changes to the owner's own things that can be undone go ahead with a receipt. Fix: "A plan in chat is its shape; put the detail where it lives (their calendar, a note) when it's theirs and can be undone, and say what you placed; what reaches others waits for their yes." | S7 |
| 4.2 | `propose_action` (`tools/live/propose-action.ts:49`) | "Ask the owner to approve one tool call in a turn that has read an email, web page or other outside content: an action, or any change…" | It contradicts the 30 Nov ruling 3 (only a stranger's content taints) and code. The tool is offered only once the run is flagged or a call came back needing a card (`tool-loop.ts:337`), and `actsOnOutside` is flag-only. Fix: "Ask the owner to approve one tool call the host held for their yes (after you flagged stranger content, or when a call came back needing a card)…" | S7 if runtime descriptions are confirmed, else S1 |
| 4.3 | H:91–93, `REMEMBERING` | "remember stores owner facts… Read the bounded owner profile as context." Meanwhile the memory files lead (`MEMORY_FILES_LEAD`) says to write files whole with `memory_files`. | Two homes and no rule for which. Fix: "What you know about them lives in your memory files (profile, notes, people, projects, health threads); keep them current with memory_files. remember records one fact with its source as a spot in the life model; read_memory searches both." Production, where `MEMORY_FILES` is off, gets the current text until the switch goes. | S7 |
| 4.4 | `rewrite_notes` (`schemas/notes.ts:13`), `write_home_card` (`schemas/home-card.ts:6`), approval label (`schemas/approvals.ts:37`) | "Never a reading or a number about the body." / "name the score, never a number." | Against the 1 Dec ruling (memory and the owner's channels may hold health numbers), and no code enforces it (S4 item 9). Fix: drop the clause. For the label, keep "one short line". | S4 owns `notes.ts`; S7 takes `home-card.ts` and `approvals.ts` after a message to S4 |
| 4.5 | `life-view.ts:27` | "Life model (search_memory reads more)" | No such tool exists; it's `read_memory`. | S4 |
| 4.6 | H:46, `WALDO_VOCABULARY` | "never against population norms" against H:83, "general, well-established information is fine" | The 29 Nov ruling is narrower: never population values *shown as the owner's*. Fix: "Speak of their body against their own usual; a population figure is general context, never theirs." | S7 |
| 4.7 | `OUTCOME_INSTRUCTION` (`run-context.ts:33`) against `BACKGROUND_WORK` (H:9, async on) | The loop run says long work "can go to start_task". The chat base says reading pages and Drive "run as background tasks, **never inside this reply**". | Not wrong (the host routes long tools to workers in chat), but stated as a rule rather than the platform fact it is. Fix: "A chat turn has about two minutes, so the host runs page, Drive and research reads as background tasks: start one with a full brief and say what you started." | S7 |

## 5. What's stale

| # | Where | Stale because | Fix | Owner |
|---|---|---|---|---|
| 5.1 | H:73 | "set_proactivity for quiet hours **and how often**". The volume setting was removed on 28 Nov, and the schema says "Kept for older apps and ignored". | "set_proactivity for quiet hours and whether mail and calendar follow-ups are on." | S7 |
| 5.2 | H:74 and `unconnectedLine` | "their tools are left out of the turn". True only while `tools/eligibility.ts` hides tools (S4 item 3). | When S1 or S4 removes the filter: "Google features not connected for this owner: …; a call to one returns how to connect." S7 changes the line in the same PR as that removal, or right after it. | S7, after S1/S4 |
| 5.3 | `schemas/notes.ts:3-7` comment and `WALDO_NOTES_MAX_CHARS` | "the host refuses a page that carries a health reading", but no code does that (S4 item 9). The 2,000 cap binds only with `MEMORY_FILES` off. | S4 item 9. | S4 |
| 5.4 | `async-tools-off-router.txt` | The older router's prompt (production) goes with #2381. | Delete it with the router. | #2381 |
| 5.5 | `DAY_CARDS` (`prompt/day-cards.ts:10`) | "The Daily Brief" against "The Brief" in the vocabulary (H:45). These are app control names, not model text, so it's harmless; noted for the app lane only. | None here. | — |

## 6. Phase 2 plan and what needs an answer first

**Small PRs, in order.** Each regenerates `async-tools-off-harness.txt` and `messaging-behavior.test.ts.snap`, so the diff shows the model's new instructions. Each bumps `VOICE_VERSION` and adds a changelog row in `WALDO_PERSONALITY_AND_VOICE.md`. None adds a test that pins wording.
1. **Base: autonomy and escalation.** 3.1–3.7 plus 2.1–2.2 (the examples).
2. **Base: contradictions and stale lines.** 1.1, 1.4, 1.6, 1.7, 1.9, 2.3, 2.4, 4.1, 4.3, 4.6, 4.7, 5.1.
3. **Descriptions.** 4.4 (`home-card`, `approvals`, after S4 replies), 4.2, 2.6, 1.8 (once runtime descriptions are confirmed).

**Questions for the orchestrator.**
- **Runtime descriptions.** The brief names `packages/contracts/src/tools/schemas/*`. The tool-level descriptions (`propose_action`, `get_health`, `raise_approval`) live in `packages/runtime/src/tools/live/*`. Should S7 edit their description text?
- **Unowned files.** Who takes `channels/night.ts` (1.2) and `tasks/loop-jobs.ts` `BASELINE_NOTES` (1.3)? S7 can, as text-only edits.
- **Eval.** The HEY-488 eval and `eval:one-loop` need `ANTHROPIC_API_KEY`, which this Mac doesn't have. Before and after numbers need a key in this worktree's environment, or a lane that has one to run them at each SHA.

**Owner.** 1.5 (lens 10, "label their state") is the owner's call.
