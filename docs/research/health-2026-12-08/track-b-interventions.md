# Track B: Interventions that improve health, energy and cognition for knowledge workers, and what an agent can do about them

Date: 2026-12-08. Read-only research.

## Method and honesty note

- Read first: the vault files (algorithms-research.md, the 61-question report, the problem-hypotheses file). Reused from the vault: Lim & Dinges 2010, Gavriloff 2018, Chauhan 2025, Barger 2006, Cyr 2023, Olson 2015, Schiller 2017, and the point that CRS is a consumer adaptation of SAFTE-FAST (the vault's "validated by the FAA" claim is not independently checked here; see section 3).
- No live PubMed or web lookups were run in this pass. Citations, effect sizes and years are from memory of primary sources. Treat every number as "verify before it reaches a prompt, a store listing or a claim to the owner". Where I am less sure of a figure I tag it [verify]. Anything not tied to a named source is tagged [inference].
- Evidence grades: **A** = meta-analysis of RCTs or guideline body; **B** = a few RCTs or RCT-meta with heterogeneity, or large well-controlled cohorts with consistent dose-response; **C** = small RCTs, lab-only, or observational only; **D** = mechanistic or practitioner claim.
- Waldo constraint reminders (from the repo rules): moving or declining meetings that involve other people needs a card before anything goes to them. Health data stays out of logs. Settings change when Waldo speaks, not whether it thinks. The founder does not want destructive optimization (section 4).

---

## 1. Intervention by intervention

### 1.1 Sleep regularity and timing (and protecting sleep opportunity)

- **Effects.**
  - Sleep duration: AASM/SRS consensus says adults should sleep 7 h or more regularly (Watson et al. 2015, Sleep / JCSM). Short sleep (<=5-6 h) is associated with ~12% higher all-cause mortality and long sleep with ~30% higher (Cappuccio 2010, Sleep) [verify RRs]. Observational.
  - Cognition dose-response: chronic restriction to 6 h for 14 days produced deficits equivalent to up to two nights of total deprivation, and subjects underestimated their impairment (Van Dongen 2003, Sleep). Belenky 2003 (J Sleep Res): 7 h time-in-bed stabilised performance, 5 h and 3 h declined steadily, and recovery after three 8 h nights was incomplete in the 3 h group. Lim & Dinges 2010 (PubMed 20438143) meta-analysis: strongest effects on vigilance/sustained attention; weaker for higher-order tasks.
  - Regularity: Sleep Regularity Index (SRI) predicted all-cause mortality better than duration in UK Biobank (n~60,000, accelerometry; Windred et al. 2024, Sleep). Regularity was linked to academic performance in students (Phillips et al. 2017, Sci Rep) and to cardiometabolic risk (Huang & Redline 2023, MESA) [verify].
  - Extension: sleep extension in habitual short sleepers reduced energy intake by ~270 kcal/day (Tasali et al. 2022, JAMA Intern Med, RCT).
  - Social jet lag (workday vs free-day mid-sleep difference) is associated with obesity, depressed mood and worse health (Roenneberg et al. 2012, Curr Biol) [observational].
- **Strength of evidence.** Duration to cognition: A/B (lab RCTs, meta). Duration to mortality: C (observational, U-shaped, reverse causation). Regularity to outcomes: C-B (large observational, few interventional trials in adults; I recall a small Manber 1996 student schedule-regularity trial [verify]). Insomnia: CBT-I is first-line per ACP (Qaseem 2016) and AASM behavioural guideline (Edinger 2021, JCSM): grade A.
- **Wearable measurability.** High for timing/regularity/duration (sleep/wake agreement with PSG is good; staging is weak: de Zambotti 2019 on Oura; Chinoy 2021, Sleep, seven devices). SRI and mid-sleep are computable from wearable data directly.
- **What an agent can do.**
  - Compute 14-day mid-sleep and SRI; keep a "bedtime anchor" (+/- 30 min) and defend it in the calendar: do not accept or propose events that force a <7 h sleep opportunity given the owner's usual rise time; flag a 7:30 am call the night after a 10 pm dinner.
  - Move a first meeting (card to the other attendees) or propose a later start when sleep debt is high and the move is cheap; propose "no-meeting before X" blocks for the owner's wake time + 90 min.
  - Wind-down reminder at anchor minus 60 min only if the owner opted in; one line, no score.
  - Weekend: protect wake time within ~1 h of weekday time rather than lecturing.
  - Escalate persistent insomnia to a CBT-I resource (digital CBT-I has real evidence: Zachariae 2016 meta [verify]); no medical advice.

### 1.2 Light exposure timing (morning and evening)

- **Effects.**
  - Phase-response: morning light advances, evening light delays the clock (Khalsa 2003, J Physiol). Evening room light (~90-200 lux) suppresses melatonin and shortens its duration (Gooley 2011, JCEM); individuals differ a lot, some are suppressed ~50% at ~8-30 lux (Phillips 2019, PNAS).
  - Consensus numbers: daytime >=250 melanopic-EDI lux at the eye, evening <=10 melanopic-EDI lux for 3 h before bed, <=1 lux in sleep (Brown et al. 2022, PLoS Biol; expert consensus built on lab data, grade B/C).
  - Camping RCT-style studies: one week of natural light shifted melatonin ~2 h earlier and reduced late-type differences (Wright 2013, Curr Biol; Stothard 2017, Curr Biol) [small n].
  - Office workers with windows slept ~46 min more (Boubekri 2014, JCSM; n=49, pilot case-control). Brighter nights and darker days predicted higher mortality in UK Biobank (Windred 2024, PNAS; observational). Day/night light patterns associated with psychiatric disorders in >85,000 people (Burns 2023, Nature Mental Health; observational).
  - Bright-light therapy for mood: effect size ~0.84 in seasonal depression and ~0.53 in non-seasonal depression (Golden 2005, Am J Psychiatry) [verify], clinical-grade 10,000 lux for 30 min.
  - Blue-blocking glasses: Cochrane 2023 (Singh et al.) found no clear sleep benefit [verify]; some small RCTs positive for insomnia (Shechter 2018). Screen-only blue light is a minor part of evening light compared with room lighting [inference from Brown 2022 framing].
- **Strength.** B for circadian mechanism, B/C for functional outcomes in office life.
- **Wearable measurability.** Partial. Apple Watch "time in daylight" and some Garmin/Oura/Samsung ambient-light proxies; phone sunrise/sunset from location. Lux at the eye is not directly available [inference].
- **What an agent can do.**
  - "Walk window": compute sunrise and the owner's wake time; if there is a free 15-20 min in the first 2 h after waking, propose it and hold it; if the first meeting collides, offer to shift (card).
  - Evening: add a dimming nudge only when the owner has a sleep goal and a late chronotype; avoid sending bright-screen reminders late.
  - Travel: pair with section 1.18.
  - Example: "Sunrise 07:12, your wake 06:50, first meeting 08:30. Moved nothing; blocked 07:20-07:40 for a walk. Skip any time."

### 1.3 Caffeine timing and cut-off

- **Effects.** 400 mg taken 0, 3 or 6 h before bed reduced sleep time even at 6 h, with ~1 h less sleep and participants not noticing (Drake 2013, JCSM) [verify magnitude]. Meta-analysis: caffeine reduces total sleep ~45 min and efficiency ~7%, lengthens latency (Gardiner 2023, Sleep Med Rev) [verify]. Half-life ~5 h (range 3-7), higher with oral contraceptives, lower in smokers [general pharmacology; inference for individual]. Performance benefit under sleep loss is real (Lieberman 2002; Wesensten 2002), but in habitual users much of the "boost" is withdrawal reversal (Rogers 2013, Psychopharmacology). Strategic caffeine plus short nap is better than either alone for drowsy driving (Reyner & Horne 1997) [small lab].
- **Strength.** A/B for sleep disruption; B for alertness under sleep loss.
- **Measurability.** No direct. Indirect via sleep latency, deep sleep, resting HR and HRV on nights after late caffeine. The owner can log it or Waldo can ask once ("coffee after 2 pm today?").
- **Agent actions.** Offer a personal cut-off at bedtime minus ~8-10 h [inference, based on half-life and Drake]; one reminder before the cut-off on days with a late meeting; propose a caffeine-nap before the 3 pm slump; run a 2-week n-of-1 (section 2) on "after-2pm caffeine yes vs no". Do not moralise; many owners will keep the espresso and that is fine.

### 1.4 Alcohol

- **Effects.** Alcohol shortens sleep latency but reduces REM, fragments second-half sleep (Ebrahim 2013, Alcohol Clin Exp Res review) and cuts overnight HRV even at low doses in real-world data from ~4,000 Finnish employees (Pietila 2018, JMIR Ment Health; wearable-based, observational, dose dependent). Risk side: the apparent protective effect of light drinking weakens when study quality is adjusted (Zhao 2023, JAMA Netw Open meta-analysis); GBD 2020 (Bryazka 2022, Lancet) found no net health benefit in younger adults [verify].
- **Strength.** A/B for sleep physiology, B for risk. Measurable effect on wearable metrics is one of the most robust, repeatable patterns in consumer data (HRV down, resting HR up, sleep fragmentation).
- **Measurability.** High (via effect, not intake).
- **Agent actions.** A mirror rather than a rule: after a night with logged or inferred drinking, show the owner's own delta ("HRV 28 below your norm, deep sleep less") only if the owner has asked for it; schedule-aware: avoid stacking an important 9 am next to a client dinner; offer an optional 2-week alcohol-free experiment. No shaming, no tracking of intake by default. Never infer alcohol use and tell a third party.

### 1.5 Movement breaks and sedentary interruption

- **Effects.**
  - Breaking up sitting (2-5 min light walking every 20-30 min) lowers post-meal glucose ~24% and insulin ~23% (Dunstan 2012, Diabetes Care, n=19); meta-analysis of acute trials confirms lower glucose/insulin with walking breaks (Buffey 2022, Sports Med) [verify magnitudes]. A 10-min walk after each meal improved glycaemia vs one 30-min walk (Reynolds 2016, Diabetologia, T2D).
  - Prolonged uninterrupted sedentary bouts >=30 min associated with higher mortality independent of total sitting (Diaz 2017, Ann Intern Med; REGARDS accelerometry).
  - 60-75 min/day of moderate activity attenuated the risk associated with 8 h/day sitting (Ekelund 2016, Lancet; harmonised meta-analysis of 16 cohorts).
  - Steps: mortality risk falls through ~6-8k steps/day in older adults and ~8-10k in younger (Paluch 2022, Lancet Public Health meta of 15 cohorts); +1,000 steps ~ -12% to -15% all-cause mortality (Banach 2023, Eur J Prev Cardiol) [verify].
  - Vigorous intermittent lifestyle activity (3 x ~1 min vigorous bursts/day, like stairs) was associated with ~38-40% lower mortality in non-exercisers (Stamatakis 2022, Nature Medicine; observational).
  - Cognition and mood: acute exercise has small positive effects on attention/executive tasks (Chang 2012, Brain Res meta; ~0.1-0.2 SD) and walking increased divergent creative output vs sitting (Oppezzo & Schwartz 2014, JEP:LMC; small n, student sample).
- **Strength.** B for glycaemic, A/B for exercise-mood (Singh 2023, BJSM umbrella: SMD ~ -0.4 for depression, anxiety, distress), C for mortality (observational), C for cognition effects of breaks.
- **Measurability.** High: steps, inactivity alerts, workout detection, stand hours.
- **Agent actions.** Highest-leverage calendar action: insert 5-10 min buffers between meetings and name them "walk"; convert a phone-only meeting to a walking call (card if others involved); after lunch hold a 10-min walk; if the day has 6+ hours of sitting meetings propose splitting the longest one into walk-and-talk. Respect Form: low readiness means walk, not run.

### 1.6 Aerobic ("zone 2") training and VO2 max

- **Effects.** Cardiorespiratory fitness (CRF) is among the strongest modifiable predictors of mortality: each 1-MET higher CRF ~ -13% all-cause and -15% CVD mortality (Kodama 2009, JAMA meta of 33 cohorts); "elite" vs "low" CRF HR ~0.20 for all-cause death (Mandsager 2018, JAMA Netw Open; n=122,007, treadmill; observational). AHA scientific statement asks CRF to be treated as a clinical vital sign (Ross 2016, Circulation). RCT-level: aerobic programmes raise VO2max ~3-5 ml/kg/min over 8-12 weeks (varies by baseline); HIIT gains slightly larger than moderate continuous (Bacon 2013; Milanovic 2015 meta) [verify]. WHO 2020: 150-300 min/week moderate or 75-150 vigorous. Aerobic exercise improves cognition modestly in adults over 50 (Northey 2018, BJSM) and depressive symptoms (Singh 2023). Aerobic exercise improves sleep quality modestly (Kredlow 2015, J Behav Med meta).
- **"Zone 2" specifically.** The lactate/mitochondrial rationale is mechanistic (San-Millan & Brooks 2018) and the polarised 80/20 model is from athletes (Seiler 2010). There are no RCTs showing zone-2-only beats mixed training for outcomes in sedentary knowledge workers [inference]. Safe frame for Waldo: "weekly minutes of moderate plus a little vigorous", not "zone 2 purity".
- **Strength.** A for CRF-mortality association strength (observational), A/B for training to CRF (RCT meta), B for mood.
- **Measurability.** Good. Wearable VO2max estimates are rank-correlated with lab but carry roughly 10-15% error [inference/verify], so track trends, not absolute values. Weekly minutes in HR zones: moderate accuracy (max HR individualisation).
- **HRV-guided training.** Small, inconsistent advantage over fixed plans in endurance (Vesterinen 2016; meta Granero-Gallegos 2020) [verify]. Use readiness to modulate day-of intensity, not to cancel the plan.
- **Agent actions.** Protect 3 weekly aerobic blocks in the calendar at the owner's best time; auto-suggest the lightest-meeting day; reschedule on conflict; if Form is low, downshift to easy walk and say so; show weekly minutes progress rather than streak counts.

### 1.7 Strength training

- **Effects.** Muscle-strengthening activity associated with 10-20% lower all-cause, CVD and cancer mortality, with the largest benefit at ~30-60 min/week; combined with aerobic activity ~40% lower all-cause (Momma 2022, BJSM meta of 16 cohorts; observational). Grip strength predicts mortality (Leong 2015, Lancet, PURE: HR 1.16 per 5 kg lower). Resistance training reduces depressive symptoms (SMD ~ -0.66, Gordon 2018, JAMA Psychiatry meta) and improves sleep quality (Kovacevic 2018, Sleep Med Rev meta of RCTs) [verify]. Small cognitive effects (Northey 2018).
- **Strength.** A/B for mood and sleep (RCT meta), C for longevity.
- **Measurability.** Low-moderate: workouts auto-detected by many watches; load and reps need a log or a connected app; HR/HRV recovery after sessions.
- **Agent actions.** Book 2 weekly 30-45 min slots; avoid placing them on the evening before a major deadline day; when sleep is short, propose a lighter session; ask for one-line logging after, never a form.

### 1.8 Meeting load and context switching

- **Effects.**
  - Meeting load vs well-being: more meetings -> more end-of-day fatigue (Luong & Rogelberg 2005, Group Dynamics), but meeting time alone is not strongly related to well-being; meeting quality/satisfaction matters (Rogelberg 2006, J Appl Psychol). Do not claim "fewer meetings = healthier" without that nuance.
  - Videoconference fatigue: Zoom Exhaustion & Fatigue scale in n=10,591 (Fauville 2021, Comput Hum Behav Rep); a within-person field experiment found camera-on days were more fatiguing (Shockley 2021, J Appl Psychol); theoretical drivers in Bailenson 2021 (Technology, Mind, Behavior).
  - Back-to-back meetings: a Microsoft EEG study of 14 people found stress markers accumulating without breaks and reset with breaks (Microsoft Human Factors Lab 2021; not peer reviewed; C/D).
  - Interruptions and switching: attention residue slows the next task (Leroy 2009, OBHDP); interrupted work is done faster but with more stress, frustration and effort (Mark 2008, CHI); brief interruptions double error rates in sequential tasks (Altmann & Trafton 2002/2004; Monk 2008) [verify]. The popular "40% productivity lost" line is a misreading of Rubinstein, Meyer & Evans 2001 [inference]; do not cite it.
  - Limiting email checks to 3/day lowered daily stress in a 1-week RCT (Kushlev & Dunn 2015, Comput Hum Behav).
  - Long hours: working >=55 h/week is associated with RR ~1.35 stroke and ~1.17 ischaemic heart disease (Pega 2021, Environ Int; WHO/ILO).
  - Fixed meeting-free days: quasi-experimental and case evidence only (e.g., Laker et al. 2022 HBR/MIT SMR reporting a survey of ~76 companies with productivity/autonomy gains at 2-3 meeting-free days) [verify; C].
- **Strength.** B for fatigue and interruption costs in lab/field; C for what specific calendar changes do to outcomes.
- **Measurability.** Calendar side: complete (hours, back-to-backs, switches, camera-on if signalled). Physiology: HRV/stress score drift across a meeting-heavy day (noisy, see vault HRV caveats).
- **Agent actions.** Defaults first: shorten to 25/50 min (a default effect is among the strongest nudge types: Jachimowicz 2019, d~0.68), enforce 5-10 min gaps, cap daily meeting hours as the owner's own preference, group meetings into blocks, decline or propose async for optional ones (card before messaging others), flag a day that will be 6+ h of video calls and suggest camera-off or walking audio for one. Show the owner a weekly "meeting load vs HRV/sleep" pattern as an experiment, not a verdict.

### 1.9 Deep-work blocks

- **Effects.** No RCT of "deep work" per se. Supporting evidence: protected "quiet time" in a software team raised perceived productivity in a field study (Perlow 1999, ASQ; one firm); interruptions and residue costs (section 1.8); flow research is largely correlational (Csikszentmihalyi); the deliberate-practice "~4 h/day" limit comes from a small violinist sample (Ericsson 1993) and should not be quoted as a law [inference].
- **Strength.** C. Mechanism plausible, field effects modest.
- **Measurability.** Calendar adherence yes; focus quality not from a wearable [inference]. Proxy: low steps plus stable HR while no meetings; or owner's own 1-tap rating.
- **Agent actions.** Block 90-120 min at the owner's peak window (see 1.17) on the day's two best slots; auto-decline conflicting low-priority invites with a polite template (card); delay non-urgent notifications during the block (owner's choice); end with a 5-min break prompt. Offer as an experiment: "protect 3 blocks this week, compare finished-task ratings".

### 1.10 Naps

- **Effects.** A short daytime nap improves alertness and some cognitive tasks, 10-30 min best, with sleep inertia risk beyond ~30 min (Brooks & Lack 2006; Dutheil 2021, IJERPH systematic review & meta-analysis) [verify]. The NASA flight-crew study found a 26 min nap improved performance ~34% and alertness ~54% (Rosekind 1995; n=47, operational, lab-adjacent). Habitual long naps (>60 min) are associated with higher cardiometabolic risk and mortality in observational data (Yamada 2015, Sleep meta) [confounded by illness and poor night sleep]. Napping does not fix chronic restriction.
- **Strength.** B for acute alertness (small RCTs, meta), C for health outcomes.
- **Measurability.** Detected by many wearables (daytime sleep), accuracy lower than at night.
- **Agent actions.** If sleep debt is high and the early-afternoon slump is observed, hold a 20-25 min nap slot between 13:00 and 15:00 with alarm; pair with caffeine only on request; skip after ~15:00 for earlier-bedtime owners; never schedule over it.

### 1.11 Breathing and HRV biofeedback

- **Effects.** HRV biofeedback (resonance breathing ~6 breaths/min) shows large pooled effects on anxiety (g~0.8) and stress in meta-analyses (Goessl 2017, Psychol Med; Lehrer 2020, Appl Psychophysiol Biofeedback, 58 studies) [verify], with heterogeneity, small samples and possible publication bias. Slow-paced breathing meta: small-to-moderate effects on stress/anxiety and HRV (Laborde 2022, Neurosci Biobehav Rev) [verify]. A 5-min/day cyclic-sighing RCT (n=108) improved mood and lowered respiratory rate vs mindfulness (Balban 2023, Cell Rep Med; effects small, 1 month).
- **Strength.** B (many RCTs, quality varies).
- **Measurability.** High during the session (HR, HRV, respiration) and for baseline drift; daytime wrist HRV is noisy (vault algorithms research).
- **Agent actions.** Offer a 3-5 min guided breath before a hard meeting or after one; follow with a measurable check (HR drop) only to reinforce what works for this owner; keep opt-in; never prescribe as treatment.

### 1.12 Nutrition timing

- **Effects.** Time-restricted eating RCTs: 8-h window plus calorie restriction did not beat calorie restriction alone for weight (Liu 2022, NEJM, n=139); 16:8 showed no significant weight benefit (Lowe 2020, JAMA IM, TREAT). Early TRE improved insulin sensitivity and BP in 8 men with prediabetes without weight loss (Sutton 2018, Cell Metab; tiny). Late eating increased hunger, lowered leptin and energy expenditure in a 16-person crossover (Vujovic 2022, Cell Metab). Late lunch eaters lost less weight (Garaulet 2013, Int J Obes; cohort). Eating close to bedtime is associated with worse sleep (Crispim 2011, JCSM). AHA 2017 statement on meal timing: evidence is limited (St-Onge 2017, Circulation) [verify year].
- **Strength.** C (mixed, small).
- **Measurability.** Low: meal times only via logging or CGM (Stelo/Oura-Dexcom exist). Overnight HR and temperature are affected by late heavy meals (observational wearable data) [inference].
- **Agent actions.** Protect lunch from meetings; a soft "last meal ~3 h before bed" tip only if the owner reports poor sleep; post-meal walk (1.5). Avoid anything that sounds like fasting targets or calorie goals: highest risk of disordered-eating harm (section 4).

### 1.13 Social connection

- **Effects.** Stronger social relationships are associated with ~50% greater survival (OR 1.50, 148 studies, n=308,849; Holt-Lunstad 2010, PLoS Med); loneliness, isolation and living alone raise mortality ~26-32% (Holt-Lunstad 2015, Perspect Psychol Sci). Intervention evidence is weaker and small, with cognitive-approach loneliness interventions the best (Masi 2011, Pers Soc Psychol Rev meta) [verify]. Weak ties raise day-level well-being (Sandstrom & Dunn 2014, small).
- **Strength.** B for association, C for interventions.
- **Measurability.** Not by wearables. Proxies: calendar (social vs work), calls, location [inference].
- **Agent actions.** Protect recurring human time (dinner, friend call) from work creep; propose a weekly "reach out" slot; suggest a walking catch-up that doubles as movement; do not message friends for the owner without a card.

### 1.14 Nature exposure

- **Effects.** >=120 min/week in nature was associated with good health and well-being in 19,806 people (White 2019, Sci Rep; observational, threshold). A 90-min nature walk reduced rumination and subgenual PFC activity vs urban (Bratman 2015, PNAS; n=38). Nature walk improved backward digit span ~20% (Berman 2008, Psychol Sci; n=38). 10-30 min of nature reduces cortisol and mood symptoms (Hunter 2019, Front Psychol, review). Green space meta-analysis: lower cortisol, HR, BP (Twohig-Bennett & Jones 2018, Environ Res; mostly cross-sectional). Attention Restoration Theory evidence is mixed (Ohly 2016, J Toxicol Environ Health B; Stevenson 2018).
- **Strength.** C/B, small effects, hard to blind.
- **Measurability.** Moderate via GPS, steps, daylight; not "nature" per se.
- **Agent actions.** Route the walk window through a park; schedule a nature-rich walk on high-load days; walking meetings via a green route; time-boxed 20 min.

### 1.15 Screen time and phone use

- **Effects.** Smartphone mere presence reducing cognitive capacity (Ward 2017, JACR) has failed replication (Ruiz Pardo & Minda 2022) [verify]. Notifications alone impair attention (Stothart 2015, JEP:HPP) and increased inattention and hyperactivity symptoms in a 1-week RCT (Kushlev 2016, CHI). Batching notifications 3x/day improved well-being in an RCT (Fitz 2019, Comput Hum Behav) [verify]. Limiting social media to 30 min/day reduced depression and loneliness in a 3-week RCT (Hunt 2018, J Soc Clin Psychol, n=143). Facebook deactivation improved well-being by a small amount (~0.09 SD; Allcott 2020, AER). Screen-time to well-being associations are tiny in large datasets (Orben & Przybylski 2019, Nat Hum Behav). Bedtime e-reader use delayed melatonin in a 12-person crossover (Chang 2015, PNAS). 24 h without push notifications produced less distraction but more anxiety and FOMO (Pielot & Rello 2017, MobileHCI), a warning about forced deprivation.
- **Strength.** C/B, small. Content and context matter more than hours.
- **Measurability.** Screen-time APIs exist (Screen Time on iOS, Digital Wellbeing) but access is restricted [inference]; phone pick-ups before bed correlate with sleep timing.
- **Agent actions.** Mostly Waldo's own conduct (batch Waldo's messages, quiet after the owner's wind-down); optionally suggest a notification batching experiment; no shaming about hours.

### 1.16 Stress recovery and microbreaks

- **Effects.** Microbreaks (<10 min) increase vigor (g~0.36) and reduce fatigue (g~-0.35) with a smaller effect on performance (Albulescu 2022, PLoS ONE meta-analysis) [verify]. Breaks during work reduce fatigue and support engagement (Kim 2017, J Organ Behav; Kuhnel 2017; Wendsche 2016/2017 reviews). A brief task diversion improved vigilance on a 50-min task (Ariga & Lleras 2011, Cognition; lab). Psychological detachment after work predicts lower strain next day (Sonnentag & Fritz 2007; Sonnentag 2017 Annu Rev). Physical-activity breaks are better than passive breaks for mood in some trials [inference; mixed].
- **Strength.** B (meta of mostly small studies).
- **Measurability.** Fair: HRV/stress score trends, resting HR; real-time stress detection is noisy and confounded (vault).
- **Agent actions.** Place 5-min breaks after 60-90 min of focused work or 3+ consecutive meetings; protect lunch; end-of-day "shutdown" prompt (detachment), once, on days the calendar ran late.

### 1.17 Chronotype-aligned scheduling

- **Effects.** Synchrony effect: performance is better at the individual's preferred time (May & Hasher 1998; Schmidt 2007, Trends Cogn Sci), though a 2025 systematic review found synchrony effects in fewer than half of younger-adult studies (Chauhan 2025, PubMed 40293205; in vault). Social jet lag is associated with worse health (Roenneberg 2012). Evening chronotype is linked to ~10% higher mortality in UK Biobank (Knutson & von Schantz 2018, Chronobiol Int; observational, confounded by schedule misfit). Aligning shift schedules to chronotype improved sleep and reduced circadian disruption (Vetter 2015, Curr Biol).
- **Strength.** C. The health-from-misfit link is plausible; the performance-from-alignment link is modest and task-specific.
- **Measurability.** Good: mid-sleep on free days from wearable data (MSFsc-like) after ~2-4 weeks.
- **Agent actions.** Use as a soft prior: put analytical work at the personal alertness peak, meetings and admin in the trough; for late types, avoid pre-9 am commitments when avoidable. Never change owner-set constraints without a card; treat as a suggestion with a reason.

### 1.18 Jet lag and travel protocols

- **Effects.** Melatonin (0.5-5 mg at destination bedtime) reduces jet lag for flights crossing >=5 time zones in most trials (Herxheimer & Petrie 2002, Cochrane). Light-and-melatonin phase-shifting guided by the phase response curve is effective (Eastman & Burgess 2009, Sleep Med Clin; Burgess 2003, J Biol Rhythms; Revell & Eastman 2005). AASM practice parameters rate melatonin as an option for jet lag (Sack 2007, Sleep) [verify grade]. Review: Waterhouse 2007 (Lancet). Consensus statement for athletes: Janse van Rensburg 2020 (Sports Med). Rule of thumb: ~1 day per time zone east, slightly faster west [inference, Waterhouse/Aschoff].
- **Strength.** B (RCTs of melatonin, lab PRC studies, expert consensus).
- **Measurability.** High: timezone change from phone, sleep timing, HR, skin temp.
- **Agent actions.** On a booked flight: build a pre-trip shift plan (3 days of 1 h shifts for 3+ zones), schedule light/dark windows by destination time, place melatonin reminders only if the owner uses it (not a medical recommendation), protect arrival-day recovery, move or avoid important meetings in the owner's biological night (card), update the plan from observed sleep midpoints. The plan should be one short card per day, not 20 reminders.

---

## 2. N-of-1 trials and self-experimentation

- **What the evidence shows.** N-of-1 RCTs (multi-crossover, randomised, ideally blinded, with washouts) are credible for stable chronic conditions and reversible interventions (Guyatt 1990; Mirza 2017 history; Duan/Kravitz AHRQ user's guide 2014). The PREEMPT RCT of mobile-supported n-of-1 trials for chronic pain (n=215) found no significant difference in pain interference vs usual care, though engagement and decisions were affected (Kravitz 2020, JAMA Intern Med) [verify details]. HCI field studies show self-experiments are feasible and engaging when guided: SleepBandits (Daskalova 2018, CHI), TummyTrials for food triggers (Karkar 2017, CHI), the self-experimentation framework (Karkar 2015, JAMIA). Hekler 2019 (BMC Med) argues for a "small data" paradigm.
- **Problems for behaviour-level n-of-1 on a wearable.** Night-to-night noise in sleep metrics is large relative to likely effects; expectancy and carryover; autocorrelation; short blocks; confounders (travel, alcohol, illness); no blinding for most lifestyle changes [inference; standard methodological points].
- **Wearables and behaviour change at the population level.** RCT results are modest or negative: tracker + lifestyle intervention produced less weight loss than the lifestyle programme alone (Jakicic 2016, JAMA); no benefit with incentives after fade-out (Finkelstein 2016, Lancet Diabetes Endocrinol); meta-analyses show ~+1,800 steps/day (Brickwood 2019, JMIR mHealth; Ferguson 2022). Patel 2015, JAMA: wearables are facilitators, not drivers.
- **Design implications for Waldo [inference unless cited].**
  - Run few experiments at once (1, at most 2), 14-21 days per arm for sleep outcomes; use alternating blocks (ABAB) rather than one before/after when feasible; pre-register the question in the owner's own words ("does a 2 pm caffeine cut-off change how I sleep?").
  - Report effect with uncertainty and say "inconclusive" often. Outcomes the owner chooses (felt energy 1 tap + one objective metric).
  - Exclude confounded nights (travel, illness, alcohol) automatically and say so.
  - Close each experiment with a decision (keep, drop, retest) and retire it; do not roll into permanent tracking.
  - The "experiment" frame also protects against guilt: failed experiments teach, they do not fail the owner.
  - Pick interventions that are reversible, low risk, fast acting: caffeine cut-off, evening light, meeting-free morning, post-lunch walk, bedtime anchor. Do not run experiments on diet restriction, supplements, or training load beyond safe ranges.

---

## 3. "Fit work to capacity": chronotype, energy management, fatigue models

- **SAFTE-FAST.** SAFTE (Sleep, Activity, Fatigue and Task Effectiveness) is a three-process model (circadian, homeostatic sleep reservoir, sleep inertia) developed at Walter Reed (Hursh 2004, Aviat Space Environ Med, "Fatigue models for applied research in warfighting"). Biomathematical fatigue models were compared against laboratory data (Van Dongen 2004, ASEM). Group-level predictions follow lab sleep-restriction curves; individual trait-like vulnerability to sleep loss is large and stable (Van Dongen 2004, Sleep 27:423), so group models mispredict individuals unless personalised. Applied use: military, aviation and rail fatigue risk management (Dawson 2011, Accid Anal Prev, review of models in work settings; Gander 2011). The vault says CRS is adapted from SAFTE-FAST; the claim of "FAA validation" is not independently checked here and should not be repeated outward without a source [inference].
  - Evidence quality: A/B for the underlying sleep, wake and circadian relationships; C for predicting a knowledge worker's output at the individual level; no RCT shows that readiness-guided task scheduling improves knowledge-work outcomes [inference].
  - Evidence on vigilance versus complex work: strongest for vigilance and sustained attention, much weaker for reasoning, writing, strategy (Lim & Dinges 2010; vault summary).
  - Organisational evidence: controllable work-time levers improved sleep outcomes in randomised workplace interventions (Olson 2015; Schiller 2017) and extended shifts and circadian disruption raise errors (Barger 2006; Cyr 2023). These are shift/clinical settings, not typical knowledge work.
- **Energy management at work.** The popular framework (Schwartz & McCarthy 2007, HBR) is practitioner-level (D). Academic work on human energy: Quinn, Spreitzer & Lam 2012 (Acad Manag Ann); knowledge workers' "little things" energy practices (Fritz, Lam & Spreitzer 2011, Acad Manag Perspect). Recovery science supports breaks, detachment, sleep and activity as drivers of next-day energy (Sonnentag 2017). Combined: B for the mechanism, C for programme effects.
- **Chronotype and scheduling:** see 1.17 (modest).
- **Design implications [inference].**
  - Use capacity signals as a planner's soft input: lower stakes or shorter blocks on low-readiness days; protect the best 2-4 h; add buffers. Treat sleep-debt and circadian trough as more reliable inputs than HRV-based daytime stress.
  - Always show the reasoning and the uncertainty; allow the owner to say "I feel fine". A false "bad sleep" signal can itself worsen perceived alertness and fatigue without changing objective vigilance (Gavriloff 2018; vault).
  - Do not turn the model into a verdict about the owner's ability. The model's purpose is to keep conflicts out of the calendar, not to rank the person.

---

## 4. Nudges: what works, what backfires, and how to avoid destructive optimisation

- **What works.**
  - Changing defaults and structure beats persuasion: default effects ~d=0.68 (Jachimowicz 2019). An agent that edits the calendar (default meeting length, buffers, walk slots) acts at the structure level, where evidence is strongest [inference on application].
  - Just-in-time adaptive interventions (JITAIs) and micro-randomised trials: contextually tailored suggestions increased near-term steps in HeartSteps (Klasnja 2019, Ann Behav Med), with an effect that waned over weeks [verify]; time-varying push notifications raised short-term engagement (Bidargaddi 2018, BMJ Glob Health) [verify]. Design framework: Nahum-Shani 2018 (Ann Behav Med).
  - Autonomy support, self-concordant goals and intrinsic motivation predict long-term maintenance (Ng 2012, Perspect Psychol Sci meta of SDT in health; Teixeira 2012, IJBNPA).
  - Habit formation is slow and variable: median 66 days, range 18-254 (Lally 2010, Eur J Soc Psychol).
- **What is overstated.** The nudge literature shows inflated averages after publication-bias correction (Mertens 2022 d~0.43; Maier 2022 argued ~0 after correction; DellaVigna & Linos 2022: nudge-unit RCTs average ~1.4 pp vs ~8.7 pp in academic papers). Plan on small effects.
- **What backfires.**
  - Notification overload: attention cost of notifications alone (Stothart 2015) and symptoms increase (Kushlev 2016); effects of reminders decay with frequency (Klasnja 2019 [verify]); the law of attrition in digital health (Eysenbach 2005, JMIR).
  - Feedback that distorts: false "poor sleep" feedback worsened perceived alertness and fatigue without changing objective performance (Gavriloff 2018). Orthosomnia, where sleep-tracker perfectionism causes insomnia, is documented in case reports (Baron 2017, JCSM; Van den Bulck 2015 commentary).
  - Calorie and fitness tracking associated with eating-disorder symptoms (Simpson & Mazzeo 2017, Int J Eat Disord; Eikey & Reddy 2017, CHI) [correlational].
  - Forced deprivation increased anxiety (Pielot & Rello 2017).
  - Loss-framed incentives raised short-term goal achievement (Patel 2016, Ann Intern Med) but that is paid-incentive evidence, not evidence that guilt and shame sustain healthy behaviour. Self-compassion predicts more health-promoting behaviour (Sirois 2015, Health Psychol meta) and an "it's okay" prompt reduced overeating after a lapse in restrictive eaters (Adams & Leary 2007).
- **Design rules for Waldo (a synthesis; mostly [inference] built on the sources above).**
  1. Act on the structure, speak sparingly. Prefer an edit with a one-line why over a reminder.
  2. No streaks, no daily scores framed as grades, no leaderboards, no "you failed" language. Report trends and ranges.
  3. One active experiment (two max) and a visible "stop" at any time; ask before starting any new domain.
  4. Silence is a valid output: if the owner ignored the last two prompts of a kind, stop that kind for two weeks, then ask once whether to resume (still thinking, still learning, just not speaking: matches the repo rule that settings change when Waldo speaks).
  5. Never nudge about weight, calories, fasting windows or body shape by default. If the owner opts in, include off-ramps and avoid numeric targets that escalate.
  6. Show uncertainty and let the owner's felt state override a score ("You may feel fine; the data says X, which is usually...").
  7. Respect constraints: if a meeting cannot move, say so and offer the compensating action, never the guilt.
  8. Celebrate adherence to the owner's own goals, not to Waldo's.
  9. Watch for compulsion signals (training through illness, repeated checking, anxiety language) and de-escalate [inference].

---

## 5. Ranked table: evidence x agent-actionability x measurability

Scores 1-5 each (5 best). Product = E x A x M. Judgement scores, not formal; "Agent" = can Waldo act through calendar, reminders, routines, tasks. Ranked by product, then by my reading of harm/benefit.

| Rank | Intervention | Evidence (E) | Agent (A) | Measure (M) | E*A*M | Grade | Notes |
|---|---|---|---|---|---|---|---|
| 1 | Movement breaks, post-meal walks, steps | 4 | 5 | 5 | 100 | B | Calendar buffers, walk slots; wearable steps native |
| 2 | Sleep regularity and sleep opportunity | 4 | 4 | 5 | 80 | A/B (duration), C/B (regularity) | Bedtime anchor, defend wake-time, no late-early stacking |
| 2 | Aerobic fitness / VO2 max (zone 2 as a minutes-per-week frame) | 5 | 4 | 4 | 80 | A (association), A/B (training) | Weekly slots; trends not absolutes |
| 2 | Jet lag / travel protocols | 4 | 5 | 4 | 80 | B | Episodic but high value; plan from flight data |
| 5 | Light timing (morning and evening) | 4 | 4 | 3 | 48 | B/C | Walk window; dim evening; lux not directly measured |
| 5 | Alcohol (personal mirror) | 4 | 3 | 4 | 48 | A/B | Effect strongly visible in HRV/RHR; no shaming |
| 5 | Capacity-aware scheduling (SAFTE-lite plus chronotype) | 3 | 4 | 4 | 48 | C | Soft input only; no individual-level proof |
| 8 | Meeting load / buffers / context switching | 3 | 5 | 4 | 60 | B/C | Calendar structure; quality matters as much as hours |
| 9 | Deep-work blocks | 3 | 5 | 3 | 45 | C | Plausible, field effects modest; focus quality not measurable |
| 9 | Microbreaks and recovery | 3 | 5 | 3 | 45 | B | Small effects, cheap |
| 11 | Chronotype-aligned scheduling | 2 | 5 | 4 | 40 | C | Modest and task-specific |
| 12 | Naps (short, early afternoon) | 3 | 4 | 3 | 36 | B/C | Acute alertness; inertia and late-nap risk |
| 12 | Breathing / HRV biofeedback | 3 | 3 | 4 | 36 | B | Opt-in; stress/anxiety effects with caveats |
| 12 | Nature exposure | 3 | 4 | 3 | 36 | C/B | Route walks through green space |
| 15 | Caffeine cut-off | 4 | 3 | 2 | 24 | A/B | Strong effect, weak direct measurability; great n-of-1 candidate |
| 16 | Strength training | 4 | 4 | 2 | 32 | A/B (mood, sleep), C (longevity) | Slots; logging is manual |
| 17 | Screen time and phone use | 2 | 2 | 3 | 12 | C | Mostly Waldo's own messaging conduct |
| 18 | Nutrition timing | 2 | 3 | 2 | 12 | C | Higher harm risk; keep passive |
| 19 | Social connection | 3 | 3 | 1 | 9 | B (association), C (interventions) | Protect time; no measurement |

(The table is sorted by priority judgement for the top eight, not strictly by product: caffeine/strength rank low on the product only because measurability is low, but both are cheap, evidence-strong, and good n-of-1 or calendar-slot candidates.)

---

## 6. Top 8 for Waldo to own first

1. **Sleep opportunity and regularity guardian** (calendar-side, not a wind-down nag).
2. **Movement and walk window** (breaks, post-meal walks, morning light merged into one walk slot).
3. **Meeting structure and deep-work protection** (25/50 defaults, buffers, back-to-back avoidance, 1-2 focus blocks; cards for others).
4. **Weekly aerobic and strength slots** protected from conflicts, intensity modulated by Form.
5. **Caffeine/alcohol/evening-light n-of-1 experiments** with 14-21 day blocks and honest "inconclusive".
6. **Jet lag and travel planning** from flight/calendar data.
7. **Recovery toolkit:** microbreaks, 20-min nap slots, 3-5 min breath before hard meetings, optional shutdown prompt.
8. **Capacity-aware planning layer** (sleep debt, circadian trough and chronotype as soft inputs; always overridable).

Open validation work [inference]: no source here shows an agent doing these things improves outcomes for knowledge workers. Waldo's own n-of-1 and cohort data will be the first evidence; define the outcome (felt energy, sleep regularity, step minutes, calendar conflicts avoided) before shipping.

---

## 7. Source list (primary and review; recall-based, verify before external use)

Sleep: Watson 2015 (AASM/SRS) Sleep 38:843; Cappuccio 2010 Sleep; Van Dongen 2003 Sleep 26:117; Belenky 2003 J Sleep Res 12:1; Lim & Dinges 2010 Psychol Bull (PubMed 20438143); Windred 2024 Sleep; Phillips 2017 Sci Rep; Tasali 2022 JAMA Intern Med; Roenneberg 2012 Curr Biol; Edinger 2021 JCSM; Qaseem 2016 Ann Intern Med; de Zambotti 2019 Behav Sleep Med; Chinoy 2021 Sleep.
Light: Khalsa 2003 J Physiol; Gooley 2011 JCEM; Phillips 2019 PNAS; Brown 2022 PLoS Biol; Wright 2013 Curr Biol; Stothard 2017 Curr Biol; Boubekri 2014 JCSM; Windred 2024 PNAS; Burns 2023 Nature Mental Health; Golden 2005 Am J Psychiatry; Shechter 2018 J Psychiatr Res; Singh 2023 Cochrane (blue-light lenses).
Caffeine/alcohol: Drake 2013 JCSM; Gardiner 2023 Sleep Med Rev; Rogers 2013 Psychopharmacology; Lieberman 2002; Reyner & Horne 1997; Ebrahim 2013 ACER; Pietila 2018 JMIR Ment Health; Zhao 2023 JAMA Netw Open; Bryazka 2022 Lancet.
Activity: Dunstan 2012 Diabetes Care; Buffey 2022 Sports Med; Reynolds 2016 Diabetologia; Diaz 2017 Ann Intern Med; Ekelund 2016 Lancet; Paluch 2022 Lancet Public Health; Banach 2023 Eur J Prev Cardiol; Stamatakis 2022 Nat Med; Chang 2012 Brain Res; Oppezzo & Schwartz 2014; Singh 2023 BJSM; Kodama 2009 JAMA; Mandsager 2018 JAMA Netw Open; Ross 2016 Circulation; Kredlow 2015; Northey 2018 BJSM; Momma 2022 BJSM; Leong 2015 Lancet; Gordon 2018 JAMA Psychiatry; Kovacevic 2018 Sleep Med Rev; WHO 2020 guidelines.
Work: Luong & Rogelberg 2005; Rogelberg 2006 J Appl Psychol; Fauville 2021; Shockley 2021 J Appl Psychol; Bailenson 2021; Leroy 2009 OBHDP; Mark 2008 CHI; Kushlev & Dunn 2015; Pega 2021 Environ Int; Perlow 1999 ASQ; Albulescu 2022 PLoS ONE; Ariga & Lleras 2011 Cognition; Sonnentag & Fritz 2007; Sonnentag 2017 Annu Rev Organ Psychol.
Other: Dutheil 2021 IJERPH; Brooks & Lack 2006; Rosekind 1995; Yamada 2015 Sleep; Goessl 2017 Psychol Med; Lehrer 2020; Laborde 2022; Balban 2023 Cell Rep Med; Liu 2022 NEJM; Lowe 2020 JAMA IM; Sutton 2018 Cell Metab; Vujovic 2022 Cell Metab; Garaulet 2013 Int J Obes; Crispim 2011 JCSM; Holt-Lunstad 2010 PLoS Med, 2015; White 2019 Sci Rep; Bratman 2015 PNAS; Berman 2008 Psychol Sci; Twohig-Bennett & Jones 2018; Ward 2017; Hunt 2018; Allcott 2020; Orben & Przybylski 2019; Chang 2015 PNAS; Pielot & Rello 2017; Herxheimer & Petrie 2002 Cochrane; Eastman & Burgess 2009; Sack 2007 Sleep; Waterhouse 2007 Lancet; Janse van Rensburg 2020 Sports Med.
Self-experiment and nudges: Guyatt 1990; Mirza 2017; Kravitz 2020 JAMA Intern Med; Daskalova 2018 CHI; Karkar 2015 JAMIA, 2017 CHI; Hekler 2019 BMC Med; Jakicic 2016 JAMA; Finkelstein 2016 Lancet Diabetes Endocrinol; Brickwood 2019 JMIR mHealth; Patel 2015 JAMA; Mertens 2022 PNAS; Maier 2022 PNAS; DellaVigna & Linos 2022 Econometrica; Jachimowicz 2019 Behav Public Policy; Klasnja 2019 Ann Behav Med; Nahum-Shani 2018; Bidargaddi 2018 BMJ Glob Health; Lally 2010; Ng 2012; Teixeira 2012; Sirois 2015; Adams & Leary 2007; Baron 2017 JCSM; Simpson & Mazzeo 2017; Eikey & Reddy 2017; Gavriloff 2018 (PubMed 29989248).
Fatigue/capacity: Hursh 2004 ASEM; Van Dongen 2004 ASEM and Sleep; Dawson 2011 Accid Anal Prev; Gander 2011; Schmidt 2007 TICS; Chauhan 2025 (PubMed 40293205); Knutson & von Schantz 2018; Vetter 2015 Curr Biol; Barger 2006; Cyr 2023; Olson 2015; Schiller 2017; Schwartz & McCarthy 2007 HBR; Quinn 2012; Fritz 2011.
