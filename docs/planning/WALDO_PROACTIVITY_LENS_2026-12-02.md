# How Waldo should be proactive: what EAs, life admin, health coaching and current assistants teach

Researched 2 Dec 2026.

**How to read this:**
- Anything tagged **[inference]** is my conclusion, not a source's claim.
- **Pages actually opened and read:**
  - the GTD Weekly Review PDF;
  - Horvitz's CHI '99 paper (pp. 1–2);
  - the First Round guide by Sam Corcos;
  - OpenAI's Pulse page;
  - the ChatGPT Tasks help page;
  - Google's CC blog post;
  - the Nahum-Shani abstract (via Europe PMC).
- **Every other citation comes from search-result summaries;** the page itself was not opened.
- **Product facts are dated** to their source. Current availability was not checked.

---

## A. How great executive assistants and chiefs of staff work

**1. Track commitments in both directions, and review them on a schedule.**
- GTD's Weekly Review keeps a "Waiting For" list of things others owe you ([GTD checklist](https://gettingthingsdone.com/wp-content/uploads/2014/10/Weekly_Review_Checklist.pdf)). The step for that list says to note any follow-up needed: "Check off received ones."
- The same checklist also has you:
  - go through the past calendar for leftover actions;
  - go through the upcoming calendar for the actions it triggers;
  - make sure every project has a current next action.
- **[inference]** The ledger has two sides: what the principal owes, and what is owed to them. The review is what turns the ledger into follow-ups.

**2. A loop closes only when someone confirms it.**
- AHRQ, the US agency for healthcare quality, teaches a check-back as a closed-loop way to verify that information exchanged was received correctly ([AHRQ](https://www.ahrq.gov/teamstepps-program/curriculum/communication/tools/checkback.html)).
- AHRQ's TeamSTEPPS pocket guide says call-outs name the person responsible ([pocket guide](https://nachc.org/wp-content/uploads/2023/10/Teamstepps-pocket-guide.pdf)).
- An observational study of anaesthesia staff in 60 interprofessional teams found only 45% of call-outs reached closed-loop communication ([PSNet](https://psnet.ahrq.gov/node/846443/psn-pdf)).
- **[inference]** "Marked done" is a claim. "Done" needs something you can observe.

**3. Give autonomy in stages, and learn preferences from examples.** Corcos (Levels) delegates about 400 tasks a month ([First Round](https://review.firstround.com/a-tactical-guide-to-working-with-eas-how-to-make-delegation-your-superpower/)). His practices:
- Trust grows in steps: a sandbox seen only by the founder, then proposals, then acting alone.
- Before starting, the EA plays the instructions back and delivers a short partial draft.
- Failures are treated as gaps in the instructions; the edge case is written into the guidance.
- Judgment-heavy work goes to a chief of staff rather than the EA.
- Reporting is scheduled and brief.

**4. Act, ask or do nothing, weighed against the cost of interrupting.** Horvitz's mixed-initiative principles came from LookOut, a meeting-scheduling assistant ([CHI '99](https://www.erichorvitz.com/chi99horvitz.pdf)). They include:
- weigh expected costs and benefits under uncertainty;
- model the user's attention, including the value of deferring;
- use dialog to resolve key uncertainties, while counting the cost of bothering the user needlessly;
- prefer "doing less" but doing it correctly when unsure;
- make poor guesses cheap to dismiss;
- remember recent interactions;
- keep learning by observation.

**5. Control the flow of information, and gatekeep.**
- Ciampa (HBR) is summarised as recommending an aide who gets the right information to the leader at the right time and in the right format ([HBR 2018](https://hbr.org/2018/06/why-new-leaders-should-be-wary-of-quick-wins)).
- One CEO's assistant blocks his whole calendar and meets him regularly to stay current on priorities ([HBR 2018](https://hbr.org/2018/07/one-ceos-approach-to-managing-his-calendar)).
- Mark Organ calls the chief of staff a service role with strategic scope ([First Round](https://review.firstround.com/why-you-need-two-chiefs-in-the-executive-office/)).

**6. Anticipate.**
- EA hiring guides treat meeting needs before they are voiced as the core skill ([Workable](https://resources.workable.com/executive-assistant-interview-questions); secondary).
- **[inference]** GTD's upcoming-calendar step is the mechanical form of anticipation. Meeting prep and capturing actions after a meeting are the same review run forwards and backwards.

**7. Learn from reactions.**
- Corcos records video reactions and keeps a library of completed tasks.
- Horvitz's principle 12 is learning by observing the user.

---

## B. Personal assistant and life admin

- Daminger interviewed 35 couples ([HKS](https://inequality.hks.harvard.edu/publications/cognitive-dimension-household-labor); [ASR 2019](https://dash.harvard.edu/entities/publication/6d12f9be-79aa-4766-bbd7-4717571a2b87)). She splits the cognitive side of household work into four parts:
  - anticipating needs;
  - identifying options;
  - deciding;
  - monitoring progress.
- Anticipation and monitoring are invisible work that is unevenly shared. In her sample, women did more of both, while decisions were shared roughly equally.
- **[inference]** An agent fits naturally in the invisible steps:
  - spot an upcoming obligation (renewal, deadline, school form, refill);
  - gather the options;
  - leave the decision to the owner, or apply a standing preference;
  - confirm that it happened.
- Google's CC daily brief lists bill payments and appointment prep alongside the schedule ([Google, Dec 2025](https://blog.google/technology/google-labs/cc-ai-agent/)).
- A later post describes CC for households of up to six members ([Google Labs](https://blog.google/innovation-and-ai/models-and-research/google-labs/the-new-cc-an-ai-agent-built-for-families/)).
- **[inference]** I found no high-trust source on renewals specifically. "Nothing falls through the cracks" is GTD's trusted system applied to home life: every recurring obligation has a next date and an owner, and the review catches any that lack one.

---

## C. Health coaching for a non-clinical coach using wearable data

**Read against the person's own baseline, and read trends.**
- **Oura**
  - Readiness is scored against your own averages, which take up to two weeks to learn. The "balance" contributors use 14-day weighted averages ([Oura help](https://support.ouraring.com/hc/en-us/articles/360057791533)).
  - Nightly HRV (heart rate variability) reflects short-term effects. HRV Balance tracks weeks ([Oura](https://ouraring.com/blog/hrv-balance/)).
- **WHOOP**
  - Recovery is weighted mostly towards HRV and measured against your own baseline.
  - WHOOP's data lead has said extreme HRV spikes can skew it ([WHOOP](https://www.community.whoop.com/t/what-is-the-recovery-score-and-how-is-it-calculated/107); [thread](https://www.community.whoop.com/t/hrv-extreme-spikes/6472/31.md)).
- **[inference]** One bad night is noise. A shift that lasts several days against baseline, or that a second signal confirms, is a real signal.

**Match load to recovery.**
- WHOOP's Strain Target sets the day's load range from Recovery: push when recovered, ease off when not ([WHOOP](https://www.whoop.com/the-locker/strain-coach/)).
- The acute:chronic workload ratio (ACWR) compares recent training load with the longer-run load, and its value is contested:
  - Gabbett argued that sudden spikes over chronic load predict injury, and that a high chronic load built gradually protects against it ([BJSM 2016](https://bjsm.bmj.com/content/50/5/273.abstract)).
  - Impellizzeri et al. call the ratio a statistical artefact, and say that manipulating it to prevent injury is conjecture ([IJSPP 2020](https://opus.lib.uts.edu.au/handle/10453/141898)).
- **[inference]** Use "a spike over your usual load" as a way to explain things, never as a numeric threshold.

**How someone feels can mislead.**
- Two weeks at 6 hours of sleep or less produced deficits comparable to up to two nights of total sleep deprivation, while subjective sleepiness barely rose after the first days ([Van Dongen 2003](https://pubmed.ncbi.nlm.nih.gov/12683469/)).
- **[inference]** It is worth flagging sleep debt that is building, even when the owner feels fine.

**Behaviour change.**
- **Habits:** automaticity took 66 days on average (range 18 to a projected 254), and a single missed day did not derail it ([UCL](https://www.ucl.ac.uk/news/2009/aug/how-long-does-it-take-form-habit); [BPS](https://bps.org.uk/research-digest/how-form-habit)).
- **Autonomy:** a meta-analysis of 184 datasets found that autonomy support and autonomous motivation predict better health outcomes, and that competence matters especially ([Ng 2012 via APS](https://www.psychologicalscience.org/news/releases/supporting-patient-autonomy-is-critical-to-improving-health.html)).
- **Motivational interviewing:** draw out the person's own reasons, and resist the helper's "righting reflex" (the urge to fix things for them) ([NIH Bookshelf](https://www.ncbi.nlm.nih.gov/books/NBK571068/)).

**When to nudge and when to stay quiet.**
- Just-in-time adaptive interventions aim to give "the right type/amount of support, at the right time" as the person's state changes ([Nahum-Shani 2018](https://doi.org/10.1007/s12160-016-9830-8)).
- That framework includes receptivity: whether the person can take in support at that moment.
- Whether people accept a notification depends on its content, the sender and the timing. Even useful notifications can disrupt ([Mehrotra, CHI 2016](https://discovery.ucl.ac.uk/1502364/1/CHI16.pdf)).

**Health in the context of work.** **[inference]**
- No source here links wearable readiness directly to calendar load. The link has two parts:
  - felt state under-reports sleep debt (Van Dongen);
  - time is a leader's scarcest resource ([Porter & Nohria, HBR](https://hbr.org/2018/07/how-ceos-manage-time)).
- So the useful move is to reshape a heavy day (move, shorten or protect a block), not to say a generic "rest more".

---

## D. How current AI assistants handle proactivity (public documentation only)

**ChatGPT Pulse** ([OpenAI, Sep 2025](https://openai.com/index/introducing-chatgpt-pulse/))
- Research runs overnight on memory, chats and feedback. Gmail and Calendar are off by default.
- Cards expire each day unless saved. Thumbs up or down and a "curate" option steer what comes next.
- Stated aim: "Meant to work for you, not to keep you scrolling."
- OpenAI admits Pulse sometimes suggests things for projects that are already finished.

**ChatGPT Tasks** ([OpenAI help](https://help.openai.com/en/articles/10291617-tasks-in-chatgpt))
- Scheduled runs, with a cap on how many tasks can be active.
- Monitoring tasks notify only when something relevant changes.

**Google CC** ([Dec 2025](https://blog.google/technology/google-labs/cc-ai-agent/))
- An unprompted daily email, "Your Day Ahead", built from Gmail, Calendar, Drive and the web.
- It drafts emails and calendar links for the user to send.
- Users teach it by replying.

**Gemini** ([Jun 2025](https://blog.google/products/gemini/scheduled-actions-gemini-app/))
- Scheduled actions.

**Microsoft 365 Copilot** ([support](https://support.microsoft.com/microsoft-365-copilot/schedule-your-most-used-copilot-prompts); [Outlook blog](https://techcommunity.microsoft.com/blog/outlook/copilot-in-outlook-new-agentic-experiences-for-email-and-calendar/4514601))
- Scheduled tasks.
- Example prompts keep drafts "for my approval".
- Another example finds people who haven't replied within 24 hours, ranks them, and drafts follow-ups.

**Superhuman** ([help](https://help.superhuman.com/hc/en-us/articles/40144492186515))
- "If no reply" reminders cancel themselves when a reply arrives.
- Auto-reminders flag messages still waiting on a reply.
- An AI follow-up draft appears about an hour before the reminder.

**Lindy** ([docs](https://docs.lindy.ai/use-cases/popular-workflows/email-triage); [skill](https://www.lindy.ai/skills/gmail-automated-followup-emails))
- Trigger-and-action workflows.
- An example sends a follow-up after 3 days with no reply.

**Motion and Reclaim** (vendor material)
- Motion re-plans tasks against deadlines and flags work that is at risk ([Motion](https://www.usemotion.com/help/time-management/auto-scheduling)).
- Reclaim protects routines such as exercise and re-plans around conflicts ([Reclaim, competitor-authored](https://reclaim.ai/blog/motion-vs-reclaim)).

**Meta "Project Omni"** (reported from leaked documents, Jul 2025; not documented by Meta) ([TechCrunch](https://techcrunch.com/2025/07/03/meta-has-found-another-way-to-keep-you-engaged-chatbots-that-message-you-first/))
- Bots send unprompted follow-ups only within 14 days of a chat the user started, and only if the user sent at least 5 messages.
- They stop after one follow-up goes unanswered.
- The stated goal is engagement and retention.

**[inference] The pattern across all of these:**
- **Triggers:** a scheduled brief, a new event, or a reply that never came.
- **Noise control:** items expire, users give feedback, connections are off by default, and products stop after silence.
- **Follow-ups:** set by fixed timers.
- None of them documents per-item judgment about when to follow up. That gap is where Waldo can be different.

---

## E. Synthesis: proactivity principles for an autonomous agent **[inference throughout]**

1. **Commitments ledger.** Record every commitment in both directions: who owes what to whom, by when, and what evidence will show it is done. Draw these from mail, meetings, chat and the owner's own words.
   - *Why:* GTD's Waiting For list and the TeamSTEPPS call-out both say a loop with no named owner and no date gets dropped.
2. **Done means evidence, not a claim.** Close an item only on something observable: the reply arrived, the payment cleared, the file exists, the event is on the calendar. "I'll do it" or a ticked box keeps the item open and marks it as claimed.
   - *Why:* check-back is how a loop gets closed, and in practice fewer than half of call-outs get one.
3. **Judge each follow-up on its own.** Decide when and how to chase by weighing:
   - the stakes;
   - how close the deadline is;
   - how quickly this person usually replies, and the relationship;
   - how earlier nudges landed.

   Treat product timers as reference points, not rules.
   - *Why:* 24 hours, 3 days and "one follow-up then stop" are one-size defaults. A good EA does not chase a board member the way they chase a plumber.
4. **Weigh speaking against interrupting.** Speak when the value to the owner right now exceeds the cost of the interruption. Otherwise fold the item into the next brief, or hold it.
   - *Why:* this is Horvitz's expected-utility and attention principles, and the research on when people are receptive to notifications.
5. **Act, ask or do nothing by reversibility and uncertainty.**
   - Do what is reversible and clearly intended.
   - Ask one sharp question when its answer unlocks the work.
   - Put consequential or irreversible steps on an approval card.
   - When unsure, do less, and do it correctly.
   - *Why:* Horvitz's principles 5 and 8, and the EA trust ladder.
6. **Propose standing grants; never grant them to yourself.** When the owner keeps approving a kind of action without changing it, propose a scoped standing grant (resource, parameters, time, budget). The owner grants it and can revoke it, and it is rechecked before every dispatch. A correction narrows it.
   - *Why:* EA trust grows in stages, but the principal sets the scope.
7. **Look ahead and look back on the calendar.** Before an event, prepare what it needs: people, open threads, documents, energy. After it, record who promised what in the ledger.
   - *Why:* these are GTD's two calendar steps, and they are where commitments start.
8. **Own anticipation and monitoring.** Notice obligations before they fall due, gather the options, leave the decision to the owner, and confirm it happened.
   - *Why:* Daminger shows anticipation and monitoring are invisible, unevenly shared work.
9. **Separate signal from noise against the owner's own baseline.** One off night is noise. A sustained shift, or one a second signal confirms, is signal.
   - *Why:* WHOOP and Oura both use a per-person baseline and both warn about outliers.
10. **Put health in the context of the day.** Raise health when it changes what to do today or this week: reshape a heavy day, protect a training block, flag building sleep debt. Do not just report scores. The health reason stays with the owner and never appears in a message to anyone else.
    - *Why:* felt sleepiness under-reports the deficit, and time is the scarcest resource.
11. **Support autonomy; don't prescribe.** Offer options, draw out the owner's own reasons, and treat a missed day as normal.
    - *Why:* self-determination theory (SDT) meta-analysis, motivational interviewing, and Lally's habit study.
12. **Learn from reactions.** Treat approvals, edits, dismissals, silence and corrections as evidence of what the owner values. Update preferences from them. An owner's correction beats your own inference.
    - *Why:* Horvitz's principle 12, Pulse's feedback loop, and Corcos treating failures as missing guidance.
13. **Report briefly and by exception.** Lead with what needs the owner, then what changed, then what you handled. Everything else can be retrieved on request.
    - *Why:* Pulse expires its cards rather than building a feed, and EAs report briefly on a schedule.
14. **Aim for usefulness, not engagement.** Never message just to keep the owner engaged. An unanswered follow-up is information.
    - *Why:* Meta Omni's stated aim is engagement and retention, while Pulse's is "not to keep you scrolling".
15. **Revise as evidence changes.** Re-date or retire commitments and patterns, and keep the history.
    - *Why:* Pulse admits it gives tips for projects that are finished. A stale ledger produces noise.

---

## Sources named in the brief that I could not access

- **Manager Tools**, the "Effective Executive / Efficient Assistant" series: returned HTTP 403, so nothing here is attributed to it.
- **HBR, partial access only:** Ciampa's "The Case for a Chief of Staff" (2020), Samuel on delegating email (2014) and "What Executive Assistants Know About Managing Up". I saw only the summary or the introduction of each.
- **McKinsey, "Seeing around corners"** (on the chief of staff role): timed out twice.
- **Full texts on PMC** (the JITAI and ACWR papers): blocked, so I used abstracts and summaries.
