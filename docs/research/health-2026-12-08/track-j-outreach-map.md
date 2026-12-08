# Track J: outreach map (programmes, collaboration targets, asks)

Researched 8 Dec 2026 (UTC). Tags: **[src]** means I opened the page. **[snippet]** means search results only. **[inference]** means my own reasoning. Quotes are kept under 15 words. Nothing here was sent to anyone.

---

## 0. Three findings that change the outreach plan

1. **Oura's API and MCP agreement puts Waldo's core loop at risk today.** The current agreement took effect 8 June 2026; the 2021 version ran to 7 June 2026. I opened it at https://cloud.ouraring.com/legal/api-agreement [src]. My reading:
   - **§4(d)** bars using the Oura API to "develop, train, fine-tune, evaluate, prompt, or otherwise provide input" to AI. **There is no written-consent carve-out in §4(d).**
   - **§4(c):** the prohibitions apply even if a user consented.
   - **§2(a)(i)** does allow processing "through the use of another technology (including any AI Platform)", but only subject to §4(d) and §6(g). That is ambiguous and needs counsel.
   - **§4(a)(iii)–(iv):** training and embeddings are barred unless Oura gives prior written consent.
   - **§2(c):** aggregators may not supply Oura data to "any AI Model, AI Platform, large language model". **§2(d)** allows more only under a separate written agreement.
   - **§4(a)(xiii):** charging users for the **MCP Server** is barred. Terra's summary framed this as API features generally.
   - The 10-user pre-approval cap is in the developer portal, not the agreement. [snippet: Terra]
   - Terra's own reading (4 Sep 2026) agrees on the AI points. [src: https://tryterra.co/blog/oura-api-ai-apps-access-permissions-commercial-restrictions]
   - So Oura is a **separate written-agreement ask**, not a partnership nicety. Until Oura grants it, Oura data should not reach Claude in production. [inference; get counsel's read of §2(a)(i) against §4(d)]
   - **Terra does not unlock Oura-to-AI.** Its aggregator path is exactly what §2(c) restricts.
2. **WHOOP's terms are looser but have clauses that matter** [src: https://developer.whoop.com/api-terms-of-use/]:
   - No training of LLMs or other models on WHOOP data (s.4.2(3)).
   - No disclosure to third parties unless the terms, users or your privacy policy authorise it (s.2.3).
   - No permanent copies, and no caching beyond the cache header (s.4.2(2)).
   - No competing with WHOOP (s.3.1(16)).
   - Charging for functionality WHOOP doesn't provide is allowed (s.3.1(2)).
   - The terms do not ban inference by a model provider outright. Waldo's privacy policy naming Anthropic as a processor is the hinge. [inference]
   - Access starts on a Sandbox tier of 10 members, then steps to 100, 1,000, 5,000 and unlimited. Each step is requested in the dashboard. [src: https://tryterra.co/blog/whoop-api-data-access-permissions-limitations-2026]
3. **Temple has said conversations don't reach a model company.** Temple says conversations are end-to-end encrypted, don't reach a model company and won't be sold for ads. [src: https://www.businesstoday.in/technology/story/humanitys-last-personal-device-temple-founder-deepinder-goyal-shares-vision-for-ai-wearable-566286-2026-11-07]
   - Waldo runs on Claude, so a "pipe Temple into our LLM" pitch will be read as a conflict.
   - The honest angle: **Temple 01 senses and talks; Waldo is the cross-device layer that acts** on the calendar, training and travel, on Temple's terms for data handling. [inference]

Two related points:
- **Ultrahuman is part competitor.** Jade is pitched as an AI that can "actually take action". [snippet] Its API agreement bars using the API for "competitive studies" against Ultrahuman. [snippet: https://ultrahumanapp.notion.site/API-Agreement-for-Developers-and-Partners-120755317a9180999ce3edcfc1047f58]
- **The a16z thesis is real and citable.** Wolf and Steinman (3 Nov 2026) wrote that value "will migrate to the companies that can figure out the action layer." [src: https://a16z.com/the-state-of-longevity/] Their action layer is mostly clinical: labs, treatment and a "healthcare home". Waldo's version is the day: training, meetings, recovery and travel. Pitch it as a specialised wedge into that thesis, not as the whole thesis. [inference]

---

## 1. Programmes, ranked by fit (Dec 2026 – Jun 2027)

How fit was judged: a pre-seed team of two founders in India, with a working agent, about 10 users and no institutional round (assumed). Each programme was then checked on four things: hard eligibility gates, relevance to a consumer health agent, whether it can be done from India, and money against dilution. [inference]

### Tier A: apply now

| # | Programme | What it gives | What it looks for | Fit for Waldo | Next date | Link |
|---|---|---|---|---|---|---|
| 1 | **South Park Commons Founder Fellowship** | $1M: $400K upfront for 7% on a standard SAFE, plus $600K guaranteed in the next external round. Over $900K in credits and perks. | Pre-idea or early teams. You must "show us how you generate ideas." | **Best near-term fit.** SPC has a Bangalore office for the 8-week bootcamp, so no SF relocation is needed. It is money for exploring, which suits narrowing the niche. | Spring 2026 deadline was 1 Feb; Fall 2026 was 2 Aug. **Spring 2027 is probably about 1 Feb 2027 (unconfirmed).** | [src] https://blog.southparkcommons.com/spc-founder-fellowship-spring-2026/ ; [src] https://www.southparkcommons.com/news/f26-founder-fellowship |
| 2 | **a16z speedrun (SR009)** | Up to $1M: $500K for 10% on a SAFE, plus up to $500K in the next round of $2M or more within 18 months. Over $10M in partner credits. No board seat. | Rolling review; under 0.4% accepted [snippet]. Founders from over 20 countries. | **Strongest story fit.** The same firm published the action-layer thesis. Requires 12 weeks in person in SF and likely a visa; a16z helps via Build in America. | SR008 window (12 Oct – 1 Nov 2026) closed. Late applications roll to **SR009, starting late July 2027** (Demo Day 5 Oct 2027 [snippet]). | [src] https://speedrun.a16z.com/faq |
| 3 | **Y Combinator** | $500K: $125K post-money SAFE for 7%, plus a $375K uncapped MFN SAFE. Pro rata right. Over $12M in credits. | Team, speed, users. | Strong. W27 (Jan–Mar 2027, SF) still takes late applications, though YC can't promise when it will reply. | W27 on-time deadline was 2 Nov; on-time applicants hear back by 11 Dec. **The next batch's dates are unpublished** (one guide guesses April–May 2027 for Summer [snippet]). | [src] https://www.ycombinator.com/apply ; [src] https://www.ycombinator.com/deal |
| 4 | **Terra Startup Accelerator** | Up to $100K of Terra API credits over 6 months. Free, no equity, decision within 10 business days. | Pre-revenue or early revenue, with health data central to the product. New to Terra. | **Easy win for breadth** (Garmin and many smaller devices). It does **not** solve Oura (see section 0). Only apply if Waldo will actually route devices through Terra. | Rolling. | [src] https://tryterra.co/accelerator |
| 5 | **Entrepreneur First, Bangalore Winter 2027** | Terms aren't on the page. | Built for individuals, but teams with a cofounder may apply; each cofounder applies separately. | Moderate. EF's edge is cofounder matching, which Waldo doesn't need. Worth it only if the terms beat SPC's. | **Apply by 4 Jan 2027** (third of four selection rounds). Programme starts Feb 2027 in Bangalore. (The AI Infra track closes 14 Dec, but it doesn't fit.) | [src] https://apply.joinef.com/ |

### Tier B: rolling or near-term, worth a parallel application

| Programme | Gives | Fit and gates | Date | Link |
|---|---|---|---|---|
| **Surge (Peak XV)** | Per-startup cap raised to $5M in Surge 12 (Sep 2026, 18 startups, including healthcare and consumer). | India's main seed programme. Better once Waldo has early pull from users in one niche. | Sources call it open year-round; **Surge 13 timing unconfirmed**. | [snippet] https://techcrunch.com/2026/09/28/peak-xv-goes-bigger-at-seed-with-new-surge-cohort-as-series-a-bar-rises/ ; https://surge.peakxv.com |
| **Accel Atoms (AI cohort, with Google AI Futures Fund)** | Up to $2M co-investment for pre-seed Indian AI applications. | Very good fit on paper: pre-seed, India, AI apps. The 2026 cohort came from over 4,000 applicants and closed 26 Jan 2026. | **No 2027 cohort announced.** The last window ran about Sep–Jan, so check now. [inference] | [snippet] https://atoms.accel.com/news/ai-cohort-2026-with-google |
| **Neo Residency** | $750K uncapped SAFE, up to 5% in the next round (reported). 3 months in SF. | Good if they will back a non-US team. Terms come from press only. | Not found. | [snippet] https://neo.substack.com/p/neo-residency-a-new-era |
| **Antler India** | Reported INR 4 Cr (about $470K) for 11%. Over $1M in perks in the AI residency. | Residency is between cohorts (the second edition closed 19 Feb 2026). **Antler Direct** is rolling. | Rolling (Direct). | [snippet] https://antler.co/location/india |
| **100X.VC** | Up to ₹1.25 Cr via an iSAFE note, for 15% future equity. | India pre-seed, rolling. Expensive in dilution for the money. | Rolling (reported). | [snippet] https://www.100x.vc |
| **NSRCEL Healthcare Incubation (IIM Bangalore, with DailyRounds)** | 5-month hybrid programme. A few startups get a grant of up to ₹1 Cr. | Health-tech focus from prototype to early revenue. Indian clinical network. | **Open or closed is unclear.** One listing (checked 18 Nov) says open; others say it closed 26 Apr 2026. | [snippet] https://nsrcel.org/healthcare-incubation-program/ |
| **Startup India Seed Fund (SISFS)** | Up to ₹20 lakh grant through an incubator, non-dilutive. | **Gates:** DPIIT recognition, incorporated within the last 2 years, Indian promoters holding at least 51%. Healthcare is a preferred sector. Pair it with an incubator such as NSRCEL. | Ongoing. | [snippet] https://myscheme.gov.in/schemes/sisfs-fs ; guidelines PDF: https://www.startupindia.gov.in/content/dam/invest-india/Templates/public/Guidelines%20for%20Startup%20India%20Seed%20Fund%20Scheme.pdf |
| **Z Fellows** | One-week cohort, with an optional $10K investment (reportedly at a $1B cap). | Cheap signal and network. | Rolling. | [snippet] https://zfellows.com |
| **Emergent Ventures India** | Grants of no fixed size, sized to the budget. | Better for a person or idea than a company. A long shot. | Rolling. | [snippet] latest cohort post: https://marginalrevolution.com/marginalrevolution/2026/10/emergent-ventures-india-20th-cohort.html |

### Tier C: perks, gated, or poor fit right now

| Programme | Status for Waldo |
|---|---|
| **Google for Startups Accelerator: India** | Equity-free, 3 months, mentors from DeepMind, Cloud and **Health**. **Gate: AI-first, Seed to Series A funded, headquartered in India.** Likely ineligible until a seed round. The 2026 window was 31 Mar – 19 Apr, so 2027 is probably about Mar–Apr (unconfirmed). [snippet] https://startup.google.com/programs/accelerator/india/ |
| **Anthropic (Claude for Startups)** | Waldo already has credits. The terms exclude companies that previously received them. Remaining upside: up to $100K more API credits through an Anthropic partner VC once funded. [snippet] https://claude.com/programs/startups |
| **OpenAI for Startups** | Credits appear to be gated through partner VCs. [snippet] https://openai.com/startups |
| **Microsoft for Startups** | Renamed from Founders Hub in Jul 2025. The Azure credit offer is now the "Investor Offer", which implies investor backing. [snippet] https://learn.microsoft.com/en-us/startups/changes-microsoft-for-startups |
| **NVIDIA Inception** | Free, no equity. **Needs incorporation.** Perks only, since Waldo doesn't need GPUs; the health channel is imaging-heavy. [snippet] https://www.nvidia.com/en-in/startups/ |
| **AWS health programmes** | AWS Activate gives up to $100K in credits. The AWS Health Impact Initiative ($100M, announced 9 Nov 2026) is for projects serving underserved populations; rolling, and for-profit social enterprises are welcome. Poor fit for a premium consumer agent. [snippet] https://aws.amazon.com/about-aws/our-impact/health-impact-initiative |
| **Techstars healthcare** | Northwestern Medicine & Techstars (Chicago) and AI Health Baltimore, about $220K. Spring 2027 windows appear closed, and they need US presence. Low fit. [snippet] |
| **HF0** | 12 weeks in SF, about 10 teams per batch. One aggregator reported $1M uncapped SAFE for 5% for a 2025 cohort. Unverified and long odds. [snippet] |
| **StartUp Health (Health Transformer University)** | Staged application taking 3–4 weeks. Equity terms not found. Brings a global health network but little India relevance. [snippet] https://startuphealth.com/apply |
| **Rock Health** | Now runs a venture fund, not an accelerator. Only an investor route. [snippet] https://rockhealth.com |
| **BIRAC BIG** | Up to ₹50 lakh over 18 months. Biotech-led. The digital health co-funding with India Health Fund is tied to infectious disease. Poor fit. [snippet] https://birac.nic.in |
| **T-Hub** | The AIC T-Hub Healthcare cohort 6 closed 10 Aug 2026 and targets later-stage MVPs. Lab32 is rolling but generic. [snippet] https://www.t-hub.co/healthcare |
| **Thiel Fellowship** | $250K over 2 years. **Age 22 or under, no degree.** Check the founders' ages. [snippet] https://www.thielfellowship.org/faq |
| **Wellcome / Gates** | No fit found. Their health grants target research and global health, not consumer agents. [inference] |
| **Continue Research (Goyal's personal $25M fund)** | Moonshot grants of $50K–$250K, proposals reviewed monthly. It is a research fund for systems-level biology, **not a door to Temple or a startup cheque.** [snippet] https://www.business-standard.com/companies/news/deepinder-goyal-continue-research-self-funding-human-ageing-biology-125102400799_1.html |
| **Pioneer, Contrary, CIIE.CO, Venture Catalysts, Axilor** | **Nothing verifiable found** on current status or terms. Do not rely on old figures. |

### Recommended sequence [inference]

1. Apply to **EF** by 4 Jan only if its terms beat SPC's.
2. Apply to the **SPC Spring 2027** fellowship by about 1 Feb.
3. Apply to **speedrun SR009** and **YC's next batch** as soon as their windows publish. Use one shared application core built on the action-layer story.
4. Apply to **Terra** if routing through it.
5. Then **Surge** or **Accel Atoms** once there is evidence of pull in one niche.
6. Collect perks (NVIDIA, SISFS) after incorporation and DPIIT recognition are confirmed.

---

## 2. Collaboration targets

### 2.1 Temple (Deepinder Goyal)

**What it is building now:**
- A head-worn wearable placed near the temple. BrainFlow (cerebral blood-flow) validation studies compared it against TD-NIRS and transcranial Doppler. [snippet]
- In Nov 2026 the vision widened: Temple 01 is a screen-free, voice-based "biologically-aware" AI companion, which Goyal calls "humanity's last personal device". [src: BusinessToday 7 Nov 2026]
- "Roomdeaf" voice: it hears only the wearer's voice. [src]
- Planned signals: HR, HRV, VO2 max, sleep, core temperature, snoring, calories. [src]
- Ships 2027. Pre-orders opened 1 Nov 2026 at a reported ₹85,000, with orders from over 62 countries. [snippet]
- Target users: athletes, executives and high performers. [snippet]
- Raised $54M at about $190M valuation. [snippet]
- Goyal says there were "zero pivots", only an expanded vision. [snippet]
- Temple offers to loan devices to **qualified researchers** for independent validation. [snippet]

**On agents or partners publicly:**
- Nothing found about a developer API or partner programme for Temple.
- Separately, Eternal's Ether platform (no-code agents) is open to businesses. It is a different product. [snippet]
- Temple's privacy stance is that conversations don't reach a model company. [src]

**What Temple might want from Waldo** [inference]:
- An action layer that turns Temple readings into concrete changes to the day.
- WhatsApp and iMessage reach.
- Calendar and other wearables' context.
- Real-world proof that its novel metrics change decisions, which supports its validation story.

**Risks** [inference]:
- Temple 01 is itself a companion, so Temple may see Waldo as overlap.
- Model-provider handling conflicts with its stated privacy line.
- Lead with "we act; you sense and talk", and offer to follow its data terms.

**First-message angle:** athletes and high performers already carry three devices and a calendar. Nobody turns that into a changed day. Ask for a device or early access to learn what BrainFlow means for a person's plans, and for a 15-minute conversation.

**Public routes:**
- Goyal's X posts are where he announces things ("Join the ride").
- His LinkedIn.
- **build@temple.com is a public hiring inbox** from his 27 Feb 2026 X post asking applicants to email it [snippet]. It is **not** a partnerships route; using it for a pitch would read as misuse.
- No published partnerships contact was found.
- The likely warm path is through Cult.fit or Eternal circles. Zomato invested in Cult.fit [snippet-level; inference that it is a path].

### 2.2 Ultrahuman (Jade, platform, API)

**Now:**
- Jade is the AI assistant inside the Ultrahuman app. [src: https://www.ultrahuman.com/science/explainers/jade/]
- It uses ring data, plus CGM and Blood Vision when the user has them. It explains metric changes and suggests next steps such as breathwork. It does not diagnose. User data isn't used for training.
- Press says it can trigger actions and will "eventually" connect to third-party services. [snippet]
- PowerPlugs is a controlled in-app store; partner-built plugins may carry charges. [snippet]
- The partner API is **not self-serve**: apply, then get onboarded at vision.ultrahuman.com. [snippet]
- UltraSignal gives raw-sensor developer kits. [snippet]

**What they'd want** [inference]:
- Distribution for Ring and Home, and Jade's planned third-party actions (calendar, messaging), which is Waldo's strength.
- They may prefer to build that themselves.

**Angle:** "Jade explains your body; Waldo moves your day. Let Jade hand off to an agent that already lives in WhatsApp and the calendar." Alternatively, simply get partner API access so Ultrahuman owners can use Waldo.

**Routes:**
- The partner API application, via the developer docs linked from the API agreement page.
- The PowerPlugs page's "Get in touch". [snippet]

**Caution:** the API agreement forbids competitive studies against Ultrahuman. Read it before applying.

### 2.3 Cult.fit

**Now:**
- 708 centres in 77 cities as of 31 Mar 2026. Next phase: geographic expansion and cross-selling apparel and equipment. [snippet]
- An AI "Smart Workout Plan". [snippet]
- A runner smartwatch ("Sprint"), though the report is undated. [snippet]
- No agent or wearable partnership in 2026 was found.

**What they'd want** [inference]:
- Retention between classes.
- Members whose plans adapt to sleep and work load. A gym's churn problem is members skipping after bad weeks.

**Angle:** a pilot at a handful of Bengaluru centres. Waldo plans each member's week around their sleep and calendar, and books the right Cult class.

**Route:** none verified. Use the corporate site's partnerships or business contact and founder LinkedIn posts. [unverified]

### 2.4 HYROX India

**Now:**
- HYROX runs India **directly**; no local licensee is named. Country head is **Deepak Raj**. [src: https://www.tribuneindia.com/news/sports/hyrox-india-unveils-2025-26-season-calendar-with-races-in-delhi-mumbai-bengaluru ; src: healthclubmanagement]
- India is about €4–5M a year to HYROX today. HYROX CEO Toetzke sees potential above €100M. Mumbai was expected to draw about 15,000 athletes, with participants from 453 Indian cities. Ahmedabad and Noida have been announced. HYROX plans seven-figure investment and is expanding 2027 capacity. [src: https://www.healthclubmanagement.co.uk/health-club-management-news/Hyrox-says-India-could-become-100m-market/363463]
- **HYROX Bengaluru: May 2027, BIEC Hall 4.** Two readings of the official page disagree: my fetch said 19–23 May [src: https://hyrox.com/event/hyrox-bengaluru/], and a search snippet of the same page said 12–16 May. Confirm on hyrox.com before booking anything.
- Bengaluru event partners: Puma, Amazfit, Myprotein, Amazon, centr, Concept2, BLACKROLL, Strava. [src]
- First HYROX Training Club X in India: Jetts Fitness, Vasant Kunj, Delhi (Jan 2026). [snippet] XtraLiving is reportedly the Hyderabad training club. [snippet]

**What they'd want** [inference]: race-prep retention for athletes between events, and data for training clubs.

**Angle:** "a 12-week Bengaluru race-prep agent." Free for HYROX training clubs' members; it plans sessions around sleep, work and travel.

**Routes:**
- The "Become a Partner" form linked from the hyrox.com event page. [src; I saw the link but didn't open the form]
- https://hyrox.com/contact/ [listed on the event page; not opened]
- The training-club directory at https://hyrox.com/gym-partners [snippet; the page didn't render]
- Approach Jetts Vasant Kunj directly as a gym pilot.

### 2.5 WHOOP and Oura developer and partner programmes

- **WHOOP:** free OAuth v2 API and webhooks. The Healthcare Partner API is invite-only. Terms are summarised in section 0. [src]
  - The first ask is the tier upgrade, not a partnership: 10 → 100 members, which needs half the current limit connected.
  - Later, a co-marketing ask, since WHOOP lacks calendar-aware planning. [inference]
- **Oura:**
  - Developer portal; Gen3 and Ring 4 users need active membership. [snippet]
  - Partnerships page: https://ouraring.com/partnerships ; partner support: https://partnersupport.ouraring.com [snippet]
  - The agreement is titled "API and MCP Agreement", so Oura runs an MCP server. [src]
  - **Ask:** a separate written agreement letting Waldo send a member's Oura data to a model provider for inference only, for named features. No training, no embeddings, no resale.
  - Until then, keep Oura out of the model path or limit it to display. [inference]

### 2.6 Terra API, Apple Health and Health Connect

- **Terra:** Quick Start plan from $499/month for 100K credits [snippet]; accelerator in section 1.
  - Useful for breadth, but not for Oura into AI (s.2(c)), and per-customer approval applies to Oura on the aggregator path.
- **Apple HealthKit:** governed by Guideline 5.1.3. Health data may not be used for advertising or data mining beyond health management or research. [snippet]
  - There is no partner programme to pitch. Featuring goes through App Store editorial. [inference]
- **Health Connect:**
  - Play Console needs a Health apps declaration, which Google reviews. [snippet]
  - Google tells **AI agents and multi-purpose apps** to use the Matchmaking API to detect available sources before requesting access. Waldo should follow this. [snippet: https://support.google.com/googleplay/android-developer/answer/12991134]

### 2.7 Indian running and cycling communities

- **Delhi Runners Group:** claims over 11,000 members.
- **Hyderabad Runners Society:** also called "largest".
- **Namma Run Club** (Bengaluru) and **Mumbai Road Runners**. [snippet]
- **ASICS:** runs about 11 running clubs and is aiming for 15, with Tata Mumbai Marathon and Chennai Marathon ties. [snippet]
- Industry voices warn of 80–85% member dormancy in big clubs. [snippet] That is exactly the problem Waldo addresses.
- **Angle:** sponsor one club's marathon training block with a free agent for its members. Measure adherence. [inference]
- **Routes:** each club's public Instagram or site. Not individually verified. Cycling communities were not researched.

### 2.8 Sports nutrition brands

- **Myprotein:** a HYROX Bengaluru partner. [src]
- **Fast&Up:** says it has partnered BCCI and IPL. [snippet]
- **Avvatar:** partnered Spartan. [snippet]
- **Pure Nutrition:** partners Chennai Super Kings (Mar 2026). [snippet]
- **Man Matters:** launched a creatine-electrolyte product. [snippet]
- Unived, The Whole Truth and Supply6 were not found in results.
- **Fit:** later and secondary. A fuelling plan inside race-prep is natural. Avoid brand-led recommendations that compromise trust. [inference]

### 2.9 Insurers with wellness programmes (later)

- **HDFC ERGO "India Gets Moving"** (with Zopper and Apple, Nov 2024): steps earn rewards up to the Apple Watch invoice value. Claim-rejection criticism was reported. [snippet]
- **ACKO:** sync a fitness tracker and complete challenges for ACKO coins. [snippet]
- **Fit:** step-count programmes show insurers pay for verified behaviour. Waldo would need outcome evidence (adherence, sleep regularity) before this is a real conversation. Park until after a cohort study. [inference]

---

## 3. The ask, per audience

### Accelerator (3 sentences)

> Waldo is one persistent agent per person, on the app, WhatsApp and iMessage. It reads their wearables and calendar and acts on the day: moving training, protecting recovery around heavy meetings, planning travel. a16z argues health value moves to the "action layer"; we're building that layer for the day, starting with endurance and HYROX athletes and founders under load. We're two founders in India with a working agent and real users, and we need capital and a cohort to prove one niche retains.

Use this only with figures the founders confirm on the day. Do not state user or waitlist numbers unless they are current.

### Temple (3 sentences)

> Temple 01 senses and listens; Waldo acts. It turns body signals into changes to the calendar, training and travel, through the channels people already use. We'd follow Temple's rules on how its data and voice are handled, and want to learn what BrainFlow should change in a person's day.

### Gym chain (Cult.fit, HYROX training clubs) (3 sentences)

> Members skip after bad weeks, not because of bad workouts. Waldo plans each member's week around their sleep, work and travel, and books them into the right class. We'd run it free for one centre's members for 8 weeks and report attendance against a comparable centre.

### Cold email to Deepinder Goyal (about 110 words; public facts only, no Waldo numbers)

> **Subject:** Temple 01 senses. Waldo acts on the day.
>
> Hi Deepinder,
>
> You've described Temple 01 as a screen-free companion for athletes and high performers. We're two founders in India building Waldo, an agent on WhatsApp, iMessage and an app. It reads a person's wearables and calendar and acts on their day. It moves a hard session after a bad night, protects recovery before a heavy meeting block, and plans around travel.
>
> We'd like to explore whether Waldo can be the planning layer for Temple wearers, on your terms for how data and voice are handled. Early access to a device would help us learn what BrainFlow should change in someone's day.
>
> Would you take a 15-minute call?
>
> [Founder name], Waldo
> [demo link, only if one exists]

Notes on the email:
- Send by **X DM or reply, or LinkedIn**. Do not send to build@temple.com.
- Every claim about Temple is from the BusinessToday article [src] or press [snippet].
- No Waldo metrics are stated.

---

## 4. Unconfirmed dates (check before relying on them)

- **SPC Spring 2027 deadline:** about 1 Feb 2027, inferred from Spring 2026.
- **YC batch after W27:** dates unpublished.
- **speedrun SR009 application window:** unpublished (rolling).
- **Accel Atoms 2027:** not announced.
- **Google for Startups Accelerator India 2027:** inferred Mar–Apr, and needs a seed round.
- **Surge 13:** timing not published.
- **NSRCEL Healthcare:** open or closed is conflicting.
- **Antler India residency:** next cohort not announced.
- **Temple 01 ship date:** "2027"; exact date and price are unconfirmed by the company.
- **HYROX Bengaluru:** two readings of the official page disagree: 19–23 May 2027 [src fetch] against 12–16 May [snippet].
- **Techstars healthcare:** Northwestern Medicine & Techstars runs 8 Mar – 3 Jun 2027 in Chicago, reportedly $220K for 5%. Techstars AI Health Baltimore's Spring 2027 applications reportedly closed 18 Nov 2026. Both likely closed and US-based. [snippet] https://www.techstars.com/accelerators/northwestern-medicine-healthcare

## 5. Not researched or not found

- Pioneer, Contrary, CIIE.CO, Venture Catalysts and Axilor: no current status or terms found.
- Cycling communities were not researched.
- No verified partnerships contact for Cult.fit or Temple.
- Oura agreement: the clauses were read via a fetch summary of cloud.ouraring.com/legal/api-agreement, not line by line. Counsel should read §2(a)(i), §4(c), §4(d) and §6(g) in full.
