# Track E: brain, stress and mental-load health — landscape, failures, frontier, moats, wedges (written 8 Dec 2026)

Question: where can a brain, stress and mental-load health agent build something defensible for founders and knowledge workers, and who is already there?

## How to read this
- **[src]** means the page was fetched this session, through a summarising fetch tool (not read raw). Ten pages qualify, and every bare [src] below resolves to one of them:
  - Big Health FAQ: https://www.bighealth.com/faqs
  - Spring Health/Alma closing release: https://www.springhealth.com/news/spring-health-alma-complete-combination
  - HLTH item on the Sword/Headspace deal: https://hlth.com/insights/news/sword-to-acquire-headspace-in-deal-worth-up-to-300m
  - Oura Cumulative Stress blog: https://ouraring.com/blog/inside-the-ring-cumulative-stress/
  - Microsoft WorkLab "infinite workday": https://www.microsoft.com/en-us/worklab/work-trend-index/breaking-down-infinite-workday
  - OpenAI's sensitive-conversations post: https://openai.com/index/strengthening-chatgpt-responses-in-sensitive-conversations/
  - FDA's Lumipulse release: https://www.fda.gov/news-events/press-announcements/fda-clears-first-blood-test-used-diagnosing-alzheimers-disease
  - TechCrunch on SB 243: https://techcrunch.com/2025/10/13/california-becomes-first-state-to-regulate-ai-companion-chatbots
  - alz.org U.S. POINTER results: https://alz.org/us-pointer/study-results
  - a16z "The State of Longevity": https://a16z.com/the-state-of-longevity/
- **[snippet]** means search-result text only. Numbers from snippets are leads, not facts. Three pages returned 403 and stay [snippet]: NIH and Hopkins on ACTIVE, and telehealth.org on Woebot.
- **[inference]** is my reasoning.
- **[bg]** is background recall that I did not check this session.
- Regulation detail is in track C, interventions in track B, and the general competitor wave in track D. This file does not repeat them.
- The a16z essay fetch confirms the phrases "healthcare home" and "Muse for healthcare", the brain/BCI section and the 39% survey figure [src]. It did **not** return the date. The date (3 Nov 2026) and authors (Daisy Wolf, Eva Steinman) come from a search snippet and track D's read [snippet], so the date stays unverified as chats-read.md said.

## 0. Bottom line
1. **Every mental-health business model that needed someone else to pay has struggled.** Prescription apps, AI therapy and meditation-to-enterprise all hit trouble. A better stress score or a better chatbot would not be a moat either: Oura, Neurable and Apple already ship stress, capacity and mood measures, and wearable stress scores agree weakly with how people say they feel. [inference from sections 1–2]
2. **What a general agent with connectors cannot easily copy** is a per-owner outcome loop. It has three parts:
   - Waldo predicts the owner's capacity (Form against Weight).
   - It acts on the owner's day: calendar, mail, sleep opportunity.
   - It scores the prediction and the action against outcomes it measures itself: a feel tap, plus a short reaction-time or attention task.

   Data access is copyable. A multi-month, scored, per-person record of what was predicted, what was done and what happened is slower to copy. [inference, unproven]
3. **Therapy-adjacent mental health is the worst wedge for a small team in 12–24 months.** It is crowded, legally narrowing state by state, and carries the heaviest safety burden. Treat it as a duty: the crisis-line fence, honest wording and a warm hand-off to human care. [inference]
4. **The serious "brain health" frontier sits elsewhere:**
   - dementia-risk prevention (the 2024 Lancet commission, U.S. POINTER, ACTIVE);
   - blood biomarkers moving into primary care;
   - brain-sensing wearables.

   The a16z essay frames the brain frontier as BCIs and neuro-wearables. The fetched read found no section on stress or mental health [src]; that read is a tool summary, not the full text. For Waldo, the credible long game is to be the structured, accountable layer around lifestyle risk factors, not to diagnose anything. [inference]

---

## 1. Landscape 2024–2026

### 1.1 Consumer apps and wearable features (brain, stress, sleep, mood)
| Product | What it does | Price | Evidence | Traction / status | Acts or advises |
|---|---|---|---|---|---|
| Headspace + Ebb (AI companion) | Meditation; Ebb is an LLM companion (Oct 2024 DTC; voice and memory Dec 2025) | Subscription | Ebb studies promised for 2026 [snippet]; one real-world multi-method study indexed [snippet https://pubmed.ncbi.nlm.nih.gov/41687100/] | Sword Health signed a deal to buy Headspace for up to $300M all-cash, expected to close early Q4 2026 [src https://hlth.com/insights/news/sword-to-acquire-headspace-in-deal-worth-up-to-300m]; Oregon approved it 28 Sep 2026 [snippet]; closing not confirmed as of 8 Dec. Headspace Health was valued around $3B in 2021 [bg]. 13% layoff reported, date unconfirmed [snippet] | Advises |
| Calm / Calm Health | Meditation, sleep stories; B2B2C clinical arm | Subscription | Limited | Covered lives: 26M (Oct 2025) to 39M (Jan 2026), per Sacra [snippet]. CEO stepped down May 2026 [snippet, secondary]. Revenue figures conflict ($300M to $596M) [snippet] | Advises |
| Rise Science | Sleep debt and circadian "energy" schedule from phone or wearable | ~$69.99/yr [snippet, vendor] | Based on established sleep science; no product RCT found | App Store presence only | Advises (schedule suggestions) |
| Bearable | Symptom, mood and factor tracker with correlations | Free; premium about $6.99/mo [snippet, unconfirmed] | None product-specific | Niche, chronic-illness users | Advises (self-correlation) |
| Welltory | HRV-based stress and energy from camera or wearables; HRV-shift alerts | Free + premium (older listing $119.99/yr) [snippet] | Self-reported | Self-claimed Product Hunt award [snippet] | Advises |
| Oura Cumulative Stress | 31-day physiological strain from sleep continuity, nocturnal HRV/RHR, micromotions, temperature, activity; launched Nov 2025 | Inside the $5.99/mo membership [track D] | Developed with Univ. of Southern Denmark (n=151, extreme high/low stress groups, CBI and PSS monthly). Oura Labs (>8,000 users): 76% of high-CS users had elevated CBI/PSS, 86% of low-CS users had low scores, 82% overall agreement with CBI. Oura calls these "initial"; generalisation study ongoing [src https://ouraring.com/blog/inside-the-ring-cumulative-stress/] | About 5M paid members [track D] | Advises. Frames burnout as a risk to prevent, not a diagnosis [src] |
| Apple Health mental wellbeing | State of Mind logging; PHQ-9 and GAD-7 "Depression/Anxiety Risk" questionnaires | Free | Standard instruments, validated only in some countries and languages [snippet https://support.apple.com/en-au/105070] | Every iPhone since iOS 17 [snippet] | Advises (risk level + resources) |
| Neurable One / MW75 Neuro | 12-channel EEG headphones; "brain battery", a "capacity" metric before burnout, smart brain breaks, alpha-peak "brain age" proxy | $499 (One, launched 1 Oct 2026); MW75 Neuro $699, sold out [snippet] | No peer-reviewed validation of the focus or capacity metrics found [snippet] | Small. Battery about 12 h with EEG on [snippet] | Advises (break nudges) |
| Muse S Athena (Interaxon) | EEG + fNIRS headband; meditation, sleep, "cognitive fitness" | $474.99; premium $49.99/yr [snippet] | Muse says it is not a medical device [snippet] | Launched Mar 2025 | Advises |
| Elemind | EEG headband with closed-loop sound to speed sleep onset | $349–$399 [snippet] | One company-funded crossover trial, n=21, all authors company employees; ~10.5 min faster onset vs sham [snippet] | Small | Acts on the body (stimulation), not on the day |

Reading: stress, "capacity" and mood measures are already a commodity, in the ring (Oura), in the phone (Apple) and in headphones (Neurable). A general agent with Apple Health or Oura connectors reads them for free. [inference]

### 1.2 AI mental-health and companion products
| Product | What happened | Lesson | Tags |
|---|---|---|---|
| **Woebot** | Rules-based CBT chatbot with FDA Breakthrough work. Announced Apr 2025 that the app would retire on 30 Jun 2025. The founder tied the closure largely to the cost and difficulty of FDA marketing authorisation, and said LLMs had moved faster than regulators. Now a small team working through partner access codes | The FDA route cost more than the business could carry, and general LLMs commoditised the conversation | [snippet https://www.statnews.com/2025/07/02/woebot-mental-health-chatbot-shuts-down-founder-says-ai-moving-faster-than-regulators/] |
| **Slingshot / Ash** | "AI designed for therapy". Free app, Jul 2025, $93M raised (a16z, Forerunner, Radical) [snippet]. Single-arm real-world preprint (~300 participants): 9 h average use, 1.02% of sessions flagged for risk; STAT called the evidence thin [snippet https://www.statnews.com/2025/11/24/slingshot-ai-mental-health-chatbot-safety-study-results/]. **Voluntarily withdrew from the UK in Jan 2026, citing regulatory ambiguity over wellbeing products** [snippet, company account] | Lots of money and a purpose-built model do not settle what the product is in law. The UK is not a safe default | [snippet] |
| **Therabot (Dartmouth)** | First RCT of a generative-AI therapy bot, NEJM AI, Mar 2025 (Heinz et al.). n≈210, 8 weeks, ~51% average depression-symptom reduction, ~6 h use [snippet] | Generative AI can help in a supervised trial. Authors say risks are not yet quantified | [snippet] |
| **Wysa** | FDA Breakthrough designation (2022, chronic pain plus depression/anxiety), not clearance. Bought April Health (human behavioural care via primary care, Mar 2025) and Kins PT (Oct 2025) [snippet] | AI-only became AI plus human care, sold through providers | [snippet] |
| **Limbic Access (UK)** | UKCA Class IIa intake/triage chatbot. NICE says ~40% of NHS Talking Therapies services use it; £4.20–£6.59 per referral [snippet] | The regulated AI that works is administrative and triage, sold to a single payer | [snippet] |
| **Character.AI** | Barred under-18s from open-ended chat (Oct–Nov 2025). Settled the teen-harm suits (Garcia and others) in principle with Google, Jan 2026, terms undisclosed [snippet https://fortune.com/2026/01/08/google-character-ai-settle-lawsuits-teenage-child-suicides-chatbots/] | Engagement-maximising companions carry real liability | [snippet] |
| **ChatGPT** | OpenAI estimate (27 Oct 2025): per week, 0.15% of active users show explicit suicidal planning or intent, 0.07% possible psychosis or mania, 0.15% heightened emotional reliance. 170+ clinicians shaped responses. Changes: routing to safer models, break reminders, encouragement of real-world connection [src https://openai.com/index/strengthening-chatgpt-responses-in-sensitive-conversations/]. Raine lawsuit alleges weakened safeguards [snippet, allegation] | At scale, any general assistant is a mental-health product whether it wants to be or not. Duet and Muse inherit this | [src]/[snippet] |
| **FDA DHAC, 6 Nov 2025** | Advisory committee on generative-AI mental-health devices. None yet authorised; emphasis on human oversight, high-acuity detection and model drift [snippet https://www.fda.gov/medical-devices/digital-health-center-excellence/fda-digital-health-advisory-committee] | No cleared path exists yet for an LLM that treats | [snippet] |

### 1.3 US state laws on AI and mental health (wording guidance; details in track C §1.7)
- **Illinois** (HB 1806 / WOPR Act, Aug 2025): bars AI from providing therapy or making therapeutic decisions. Fines up to $10k. Self-help is outside its scope. [track C src]
- **Nevada** (AB 406, 2025): bars AI from providing mental or behavioural healthcare or *claiming* it can, with fines up to $15k [snippet]. Nevada, Tennessee and Maine bar representing an AI as a qualified mental-health professional [snippet, APA tracker https://www.apa.org/topics/artificial-intelligence-machine-learning/state-ai-laws-psychologists].
- **Utah** (HB 452, in force 7 May 2025): covers mental-health chatbots. Requires:
  - AI disclosure;
  - no sale or sharing of a user's identifiable health information or input;
  - limits on ads inside conversations.

  Fines up to $2,500 per violation [snippet].
- **California SB 243** (signed 13 Oct 2025, in force 1 Jan 2026), "companion chatbots":
  - disclose that the user is talking to AI;
  - may not present as a healthcare professional;
  - must keep and publish a suicide and self-harm protocol with crisis referrals;
  - break reminders for minors;
  - reporting to the Office of Suicide Prevention from Jul 2027 [src https://techcrunch.com/2025/10/13/california-becomes-first-state-to-regulate-ai-companion-chatbots; snippet for reporting date].
  - Coverage turns on "anthropomorphic features" and the ability to "sustain a relationship across multiple interactions." The exclusions (customer service, operational purposes, productivity) may not cover a persistent personal agent, and law firms warn the scope is broad [snippet, Crowell/FPF].
  - **Whether Waldo is a "companion chatbot" is unresolved [inference]. Check the chaptered text.**
- **2026:** Bloomberg Law counts 15 states with chatbot laws, 10 signed in 2026, several requiring self-harm detection and crisis-referral protocols [snippet]. Oregon SB 1546 and Washington HB 2225 are new 2026 chatbot laws [snippet, FPF chart].

**Wording lines for Waldo (no new gates)** [inference from the above plus track C]:
- Never call Waldo a therapist, counsellor or "AI therapy".
- Never say it treats, diagnoses, detects burnout, or scores depression or anxiety risk.
- Use: stress load, strain trend, recovery, capacity, focus, energy.
- The existing crisis-line fence already covers the substance of SB 243's protocol. If Waldo is covered, the remaining work is wording and process, not a new gate:
  - publish a plain description of the protocol on the website;
  - make the AI disclosure;
  - file annual reports to the Office of Suicide Prevention from Jul 2027.

### 1.4 FDA-cleared digital therapeutics (prescription)
| Product | Indication | Price / payment | Evidence | Business result |
|---|---|---|---|---|
| **SleepioRx** (Big Health) | Insomnia, adults 18+ | Prescription. Medicare DMHT codes G0552–G0554 from 1 Jan 2025, billed "incident to" a provider; commercial coverage varies [src https://www.bighealth.com/faqs] | 17 RCTs. Placebo RCT: 76% healthy sleep vs 29% sham and 18% usual care (Espie 2012) [src, vendor-cited] | Raised $23.7M in Feb 2026 [snippet]. Revenue undisclosed |
| **DaylightRx** (Big Health) | GAD, adults 22+ | Same codes [src] | RCT: 71% GAD remission vs 35% control (Carl 2020) [src, vendor-cited] | As above |
| **Rejoyn** (Otsuka/Click) | Adjunct for MDD on antidepressants, 22+ | Cleared Mar 2024. $50 intro cash price; $200 list to insurers; no insurer at launch [snippet https://www.statnews.com/2024/08/13/digital-therapeutic-otsuka-rejoyn-major-depressive-disorder/] | Pivotal vs sham: significant MADRS difference [snippet] | No uptake figures found [gap] |
| **EndeavorRx** (Akili) | Paediatric ADHD (video game) | Rx, then OTC | Cleared 2020 [bg] | 2023 revenue $1.7M total, $523k from EndeavorRx, net loss $59.5M. Sold for ~$34M in 2024 after a ~$1B SPAC valuation in 2022 [snippet https://www.statnews.com/2024/05/29/virtual-therapeutics-acquire-akili-video-games-adhd/] |
| **Freespira** | Panic disorder, PTSD (capnometry-guided breathing); adolescent clearance May 2025 | ~$2,000 self-pay [snippet]. Covered by a few payers (VA, Highmark, some Medicaid). BCBS Texas (Dec 2025) calls it investigational [snippet] | Company-reported 54% and 44% symptom reduction in adolescents [snippet, vendor] | Small; coverage patchy |

Acts or advises: all of them deliver treatment content inside a prescribed course. None acts on the user's day. [inference]

### 1.5 Pear Therapeutics (why it failed)
- reSET was the first FDA-cleared prescription digital therapeutic (2017).
- Pear filed Chapter 11 in Apr 2023. Assets sold for just over $6M.
- 2022: revenue $12.7M, net loss $75.5M.
- In Oct 2022 only ~10 states, a few BCBS plans and SelectHealth covered any product. Medicare had no benefit category.
- The co-founder blamed payers' ability to deny effective, cost-saving therapies [snippet https://www.mobihealthnews.com/news/pear-therapeutics-files-bankruptcy].
- Root cause [inference]: clearance created a product that could only be sold through a prescriber and paid for by a payer that had no reason to pay. Pharma-style evidence costs met software-style prices with no reimbursement code. The CMS DMHT codes (2025) arrived two years too late for Pear and still require a prescriber and "incident to" billing.

### 1.6 Workplace mental-health platforms
| Company | Status 2026 | Notes |
|---|---|---|
| **Spring Health** | Closed its Alma acquisition on 1 May 2026 (no price disclosed). Claims >170M lives. Calls itself "AI-native". Claims 92% of members improve and a 52% cut in mental-health claims costs [src https://www.springhealth.com/news/spring-health-alma-complete-combination, vendor claims]. Last confirmed valuation $3.3B (2024) [snippet] | Consolidating toward "lifelong" care, employer plus payer |
| **Lyra Health** | Private. Last confirmed round Series G, $235M, Jan 2022. 2021 revenue ~$1B per CB Insights [snippet, stale] | No fresh figures [gap] |
| **Headspace** | Being bought by Sword (above) | Mental health folded into a multi-condition virtual-care company |
| **Modern Health** | No 2025–26 data found | [gap] |

Acts or advises: these deliver care (coaching, therapy, psychiatry) through human clinicians with AI navigation, paid per employee or per covered life. None acts on the member's calendar or mail. [inference]

Reading [inference]: employer mental health is consolidating into a few large networks of human clinicians with AI on top. A 12–24-month startup cannot enter that channel. It is also a channel that sells *care*, not *performance*.

### 1.7 Digital cognitive assessment
| Company | What | Who pays | Evidence / traction |
|---|---|---|---|
| **Linus Health** | iPad DCTclock (digital clock drawing), Core Cognitive Evaluation | Health systems, primary care, pharma | Correlates with amyloid PET in one study; $55M Series B (date unclear) [snippet] |
| **Cogstate** | Brief computerised cognitive tests (ASX: CGS) | Mostly pharma trials | FY25 (to Jun 2025) revenue ~US$53.1M (+22%), of which clinical trials US$50.6M. Healthcare revenue fell after licensing changes [snippet, ASX filing summary] |
| **Cambridge Cognition** | CANTAB | Pharma trials, academia | No 2025 figures found [gap] |
| **BrainCheck** | Digital cognitive battery for primary care, built around Medicare CPT 99483 (cognitive assessment and care plan; ~$266 in 2025 per vendor guide) | Clinicians via Medicare | Says itself it is not intended to diagnose [snippet]. Funding unknown [gap] |
| **Creyos** (ex-Cambridge Brain Sciences) | Web-based cognitive tasks; primary-care Care Planning (Sep 2025); Redox EHR integration | Clinicians | [snippet] |

Acts or advises: all of these are measurement sold to clinicians or trial sponsors. They advise the clinician, not the person tested. Consumer prices are not published. [inference]

Reading [inference]: validated cognitive tests make money from pharma trials and Medicare-billed clinic visits, not from consumers. Licensing a brief, validated task for a consumer wellness context may be possible; terms are unknown.

### 1.8 Brain-health longevity
- **Blood biomarkers are moving into primary care:**
  - Fujirebio Lumipulse pTau217/Aβ42 ratio, cleared 16 May 2025. Adults 55+ with symptoms, specialist setting. "Not intended as a screening or stand-alone diagnostic test." 91.7% PPV and 97.3% NPV vs PET/CSF in 499 samples [src https://www.fda.gov/news-events/press-announcements/fda-clears-first-blood-test-used-diagnosing-alzheimers-disease].
  - Roche Elecsys pTau217 (with Lilly), cleared Aug 2026 for primary and specialty care; Quest lab service planned [snippet].
- **Gamma stimulation:** Cognito's Spectris HOPE pivotal trial (n=673, Nov 2026) missed its primary endpoint. A mild-AD subgroup favoured the device; the company targets authorisation by end-2027 [snippet https://www.fiercebiotech.com/medtech/cognito-phase-3-flops-light-and-sound-alzheimers-trial-sees-signal-hope].
- **Lifestyle trials:**
  - U.S. POINTER (JAMA, 28 Jul 2025), two years. The structured arm had 38 facilitated meetings, a prescribed exercise plan, the MIND diet, BrainHQ training 3×/week and regular health-metric review. It beat the self-guided arm (6 meetings) on global cognition. Both arms improved; imaging changes were similar [src https://alz.org/us-pointer/study-results]. Funded and promoted by the Alzheimer's Association.
  - ACTIVE 20-year follow-up (Alzheimer's & Dementia: TRCI, Feb 2026). In the speed-of-processing *with boosters* arm, 40% were diagnosed with dementia vs 49% of controls (~25% relative). Memory and reasoning arms showed no such effect. Diagnoses came from claims. One author holds Posit Science stock. Association, not proof of prevention [snippet; NIH and Hopkins pages 403].
- **Consumer brain-longevity brands** (Prenuvo-type MRI, longevity clinics) were not researched here [gap].
- Acts or advises: the biomarker tests and Spectris are clinical tools used through a clinician. POINTER and ACTIVE are trial programmes, not products (BrainHQ is the consumer product behind both training arms; price not checked). Nobody here acts on the person's day. [inference]

---

## 2. What failed and why

| Failure mode | Cases | What it means for Waldo [inference] |
|---|---|---|
| **Engagement decay** | Median 15-day retention of mental-health apps 3.9%, 30-day 3.3% (Baumel et al., JMIR 2019, 93 Android apps; peer support, mindfulness and trackers held up better) [snippet https://www.jmir.org/2019/9/e14567] | A product that needs the owner to open it daily dies. Waldo must earn its value from data it already has and actions it takes, and ask for at most seconds a day (a feel tap). |
| **Reimbursement** | Pear (bankrupt), Akili ($523k from EndeavorRx), Rejoyn (no payer at launch), Freespira (BCBS TX "investigational"); DMHT codes exist but are prescriber-bound | Do not plan a business that needs a payer in the first 24 months. |
| **Cost of evidence and authorisation** | Woebot closed its app over FDA-path cost; no generative-AI mental-health device authorised as of DHAC Nov 2025 | Clearance is a multi-year, multi-million bet with no assured revenue. |
| **Safety incidents and liability** | Character.AI settlements; Raine v. OpenAI (allegations); OpenAI's own prevalence numbers | An always-on agent that talks daily will meet crises. The crisis-line fence and honest limits are table stakes, not a moat. |
| **Regulatory ambiguity in "wellness"** | Ash's UK withdrawal (Jan 2026); 10 state chatbot laws in 2026 | Wording discipline matters more than features. Watch companion-chatbot definitions. |
| **Pivot drift** | Mindstrong (digital-phenotyping biomarkers, then a virtual-therapy clinic, then shut down in 2023, assets to SonderMind) [snippet] | Passive-sensing "biomarkers for mental illness" did not become a product. Do not promise passive mental-state detection. |
| **Category compression** | Headspace sold to Sword for up to $300M; Calm leadership change and layoffs | Meditation content is a commodity, and LLMs commoditise conversation. |
| **Measurement validity** | ~800 students on Garmin: self-reported and physiological stress showed "very weak to no associations" for most people. HRV stress classifiers in the wild reach ~56% vs a 50% baseline. Stress models lose accuracy across devices [snippet, multiple] | A stress *score* is weak ground truth. Use physiology for trends and recovery, and ask the owner how they feel. |
| **Unvalidated neurotech claims** | Neurable focus and capacity metrics: no peer-reviewed validation found. Elemind: one n=21 company study | Partner for data if useful. Never repeat partner claims as Waldo's. |

---

## 3. The frontier: where credible people are heading

| Direction | Who / evidence | Credible or hype | Relevance to Waldo [inference] |
|---|---|---|---|
| **Dementia-risk prevention through modifiable factors** | 2024 Lancet standing commission (Livingston et al.): 14 factors (adds vision loss and high LDL), ~45% of dementia "could be prevented or delayed" (accepted text says 49%). Theoretical population-attributable fraction [snippet https://discovery.ucl.ac.uk/id/eprint/10196488/] | **Credible as a population estimate, not individual prevention.** Calls for action across the life course, including midlife (hypertension, hearing, physical inactivity, social isolation, depression) [bg] | The midlife factors are the knowledge worker's day: sleep, movement, BP, social contact, hearing. Waldo can act on scheduling and follow-up. |
| **Structure and accountability beat self-guidance** | U.S. POINTER: structured > self-guided [src] | **Credible, effect size not checked** (JAMA paper not read) | This is the strongest evidence that an *agent's* job (structure, scheduling, review, follow-up) is the active ingredient, not information. |
| **Brief cognitive training with boosters** | ACTIVE 20-year [snippet] | **Promising, contested** (single arm, claims data, conflict of interest) | Do not claim prevention. A speed task could be a measurement, not a treatment. |
| **Prevention and AI over "anti-ageing"** | Topol, *Super Agers* (2025): predict and prevent age-related disease; five pillars (lifestyle, cells, omics, AI, drugs and vaccines) [snippet https://www.scripps.edu/news-events/news/20250506-topol-super-agers/] | **Credible framing**; specific claims not checked | Aligns with "longevity as end goal". Topol stresses evidence over hype, which matches Waldo's wording discipline. |
| **Biomarker-driven brain care in primary care** | Lumipulse [src], Roche pTau217 [snippet] | **Credible, clinical** | Waldo stays out of diagnosis. It can help an owner *act*: book the appointment, keep the follow-up. |
| **Measurement-based care** | Repeated standardised measures in therapy. Clinicians alone detect deterioration in ~21% of worsening patients [snippet]. Joint Commission required MBC from 2018 [snippet] | **Credible in clinics** | Principle to borrow: repeated brief measurement beats impressions. Waldo's outcome loop is MBC for performance. |
| **"Healthcare home" / action layer** | a16z (Nov 2026; the fetched read found no stress or mental-health section): "racing to build the ultimate healthcare home"; value moves to "the action layer"; room for "Muse for healthcare" around needs generalists won't prioritise; multiple winners [src] | **Investor thesis, not evidence** | Supports acting over advising. a16z's action layer is clinical logistics (tests, appointments, prescriptions), not the workday. |
| **Neuro-wearables and BCI** | a16z: brain wearables "will become a real consumer category"; 39% of its survey would use non-invasive brain sensing for sleep, focus or mood [src]. Neurable One, Muse Athena shipping [snippet] | **Direction credible; consumer value unproven** (no validated metrics) | Integrate, don't build. EEG as an optional input later. |
| **Generative-AI therapy** | Therabot RCT [snippet]; FDA DHAC [snippet]; Ash | **Early; evidence thin outside trials**; legal headwind | Not Waldo's lane (section 0). |

What the frontier does *not* contain: any credible claim that passive phone or wearable signals can diagnose depression, burnout or cognitive decline in individuals (Mindstrong, the weak stress-validity evidence) [inference].

---

## 4. Moats: what a general agent with health connectors cannot easily copy (12–24 months, small startup)

| Candidate | Verdict | Why |
|---|---|---|
| **Longitudinal per-person outcome data + learning loop** | **Real, if built deliberately. The main bet.** [inference, unproven] | Duet and Muse can read the same Apple Health and Oura data. Two things they lack by default: (a) an outcome Waldo measures itself, repeatedly (a feel tap, plus a 1–3 minute reaction-time or attention task; track B and the chats point to PVT-style tasks); (b) a log of Waldo's own actions on the day (moved the 9 am, cleared Friday, protected a sleep window) scored against those outcomes. After 3–6 months this is a per-owner model of "what load costs this person and what helps". It is hard to recreate without the history. Risks: the owner stops tapping (Baumel), and the loop needs enough events to learn anything. |
| **Validated measurement (own or license a cognitive test)** | **Partly real; license or adopt, don't invent.** | Cogstate and Cambridge Cognition sell to pharma, so a consumer licence may exist (terms unknown). Open tasks (PVT) are validated for alertness. Owning a newly validated test costs years. The task is most valuable as the loop's outcome variable, not as a product. |
| **Regulatory clearance** | **Not a moat in this window.** | Pear, Akili, Woebot and Rejoyn show clearance does not bring revenue without a payer, and DMHT billing is prescriber-bound. Clearance would also pull Waldo out of wellness wording into device obligations for every claim. |
| **Clinician / care pathway** | **Not near-term. Hand-off only.** | Illinois and Nevada restrict AI in care. Incumbents (Spring+Alma, Sword+Headspace, Wysa+April) own clinician networks. Waldo can *book* the owner's own clinician or therapist (action layer) without becoming care. |
| **Payer or employer channel** | **Not reachable in 12–24 months.** | Consolidating incumbents with covered-lives contracts. Later option: founder-led teams buying seats. |
| **Sensor partnerships** | **Weak.** | Oura, WHOOP and Neurable sell APIs to everyone and build their own stress and capacity features (Oura Cumulative Stress). Partnerships help with coverage, not defensibility. |
| **Published evidence** | **Medium, slow.** | One preregistered N-of-1 or small cohort study of the outcome loop with an academic partner (the Therabot route) would differentiate from vendor-blog validation (Oura, Neurable). 12–24 months is tight but feasible for a pilot. |
| **Brand trust on sensitive data** | **Real but earned, not declared.** | Utah bars selling or sharing mental-health chatbot input; general platforms carry ad and engagement incentives (the Raine allegations). Trust comes from behaviour: no ads, no data sale, export and forget that work, plain wording. Secondary moat. [inference] |
| **Community** | **Weak as a moat; possible as a channel.** | Founder communities (accelerators, operator groups) could be distribution. Mental-health community products (peer support) retain better per Baumel, but that is a different product. |

**Net [inference]:** the defensible asset is the *scored loop* (predict capacity, act on the day, measure the result, learn per owner), sitting on brand trust. Everything else is either copyable (data access, stress scores), a cost centre (clearance), or held by incumbents (channels, clinicians).

---

## 5. Candidate wedges for founders and knowledge workers

Ranked by fit to the evidence. The gap (track D, confirmed here): incumbents advise but don't act; generalists act but have no capacity model.

### W1. Capacity-matched days (mental-load budgeting) — **strongest**
- **Problem.** Three data points:
  - Microsoft (Jun 2025): workers are interrupted every 2 minutes, 275 times a day. **Both figures come from the top 20% of users by ping volume.** 1 in 3 say the pace is impossible to keep up with. Meetings after 8 pm are up 16% [src https://www.microsoft.com/en-us/worklab/work-trend-index/breaking-down-infinite-workday]. The top-20% slice is plausibly where founders sit [inference].
  - Gallup 2025: 40% of employees felt a lot of stress the previous day; managers 42%. Manager engagement fell to 27% in 2024, and to 22% in 2025 per secondary coverage of the 2026 edition [snippet].
  - Founder prevalence (Freeman: 49% of 242 founders reported a condition) is weak: small, self-selected, and larger studies found no difference [snippet]. Use as colour only.
- **What Waldo does (acts):**
  - Each evening and morning, reads Form (sleep pressure, body clock) against Weight (tomorrow's meetings, deadlines, inbox).
  - When demand exceeds capacity, proposes and makes changes on the owner's own calendar: moves deep work into the Form peak, shortens or stacks meetings, adds buffers, batches mail triage, protects the sleep window.
  - Asks before anything sent to another person.
- **Hard to copy:** the scored loop (section 4); the life model knows which meetings and people are movable [inference].
- **Zone:** general wellness (energy, focus, sleep, stress) [track C]. Wording: "capacity", "load", "protect your focus".
- **Biggest risk:** Duet or Muse adds a "busy-day + Apple Health sleep" heuristic that is good enough. Form is not yet shown to predict next-day cognition (chats-read). If it doesn't beat a sleep-hours heuristic, there is no moat.

### W2. Strain-trend early warning that changes next week — **strong, crowded on the measurement side**
- **Problem:** sustained strain without recovery. Oura already sells a 31-day strain score checked against burnout and stress questionnaires (82% agreement with CBI, vendor data) [src]. Neurable markets a "capacity before burnout" metric [snippet]. Demand for the measurement is real; acting on it is not served.
- **What Waldo does:**
  - Ties the physiological trend to its *causes in the owner's life*: which weeks, which meeting load, travel, late mail.
  - Acts: lightens next week, books recovery blocks, holds non-urgent requests, schedules the owner's own GP or therapist when the owner asks.
- **Hard to copy:** linking demand (mail and calendar history) to strain over months is the Form-against-Weight differentiator. Oura sees the body but not the day; Duet sees the day but has no strain model [inference].
- **Zone:** wellness, *if worded as strain and recovery*. Never "burnout detection" or "you may be depressed".
- **Biggest risk:** weak validity of wearable stress, so false alarms erode trust. Mitigation is wording plus asking the owner (feel tap), not a filter.

### W3. A personal cognitive baseline (the outcome variable) — **enabling wedge; needed for W1 and W2 to be defensible**
- **Problem:** nobody can tell knowledge workers whether today's head is worse than their own normal. Wearables measure the body, not cognition. Measurement-based care shows repeated brief measures beat impressions [snippet].
- **What Waldo does:**
  - Offers a 60–180 s reaction-time or attention task a few times a week, timed by Waldo (e.g. after short sleep or a heavy day).
  - Builds the owner's own baseline and uses it to score Form and the actions Waldo took.
- **Hard to copy:** a general agent doesn't run timed tasks or keep a scored per-person series [inference].
- **Zone:** wellness when framed as alertness and focus against your own baseline. **Device risk if framed as detecting cognitive impairment or decline** [track C red zone].
- **Biggest risk:** engagement decay, practice effects, and that it feels like homework to founders. If fewer than about half of owners do it weekly, the loop starves [inference; threshold is a guess to test].

### W4. Brain-health habits plan, run by the agent (long horizon) — **direction, not yet a wedge**
- **Problem:** the Lancet midlife risk factors (inactivity, hypertension, hearing, isolation, poor sleep) are what knowledge workers neglect. POINTER says structure and accountability beat self-guidance [src].
- **What Waldo does:**
  - Acts as the structured arm: schedules training and walks against Form, books BP, lipid and hearing checks, keeps social commitments on the calendar, reviews adherence monthly.
  - Plays the POINTER "health-metric review" role with the owner's own data.
- **Hard to copy:** multi-year adherence record plus the life model [inference].
- **Zone:** FDA general wellness category 2 (healthy lifestyle in the context of a lifestyle-linked disease) is possible but amber. Say "habits linked to long-term brain health"; never "prevents dementia" or "lowers your Alzheimer's risk by X%".
- **Biggest risk:** 30–45-year-old founders don't feel dementia urgency, so payoff and retention are decades apart. Best as a layer on W1, not a lead offer.

### W5 (anti-wedge). Mental-health support / AI therapy — **do not lead with this**
- **Problem is real and acute:** OpenAI's prevalence numbers and Gallup's stress data.
- **Why not:**
  - crowded and funded (Ash $93M, Spring/Lyra/Sword);
  - legally narrowing (Illinois, Nevada, Utah, SB 243, 10 new state chatbot laws in 2026);
  - no FDA path for generative AI yet;
  - safety liability (Character.AI).
- **What Waldo does instead:**
  - keeps the crisis-line fence and speaks plainly about its limits;
  - finds and books the owner's own human care when the owner asks, or offers it when Waldo judges it fits;
  - can read and discuss the owner's own Apple PHQ-9 and GAD-7 results. Wording guidance: call them Apple's questionnaire result, not a diagnosis.

---

## 6. Gaps and checks
- SB 243 chaptered text (403 on LegiScan): does a persistent personal agent fall under "companion chatbot"? Check before a California launch.
- JAMA U.S. POINTER effect sizes; Lancet accepted-text exact figures; Therabot exact n and effect sizes. Not read in full.
- Rejoyn uptake; Lyra and Modern Health figures after 2022; Cambridge Cognition 2025 results; BrainCheck funding; Big Health revenue. Not found.
- Licensing terms for a consumer cognitive task (Cogstate, Cambridge Cognition) vs open PVT. Unknown; ask vendors.
- Whether Ash returned to the UK; MHRA position on wellbeing chatbots (link to track C §2.4).
- Headspace's ~$3B 2021 valuation is recall [bg]; confirm before external use.
- Consumer brain-longevity brands (brain MRI, longevity clinics) not researched.
- Every [snippet] number above needs a primary-source check before external use.
