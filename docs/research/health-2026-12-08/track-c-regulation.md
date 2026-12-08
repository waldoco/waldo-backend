# Track C: what Waldo can legally claim and do in health (as of 8 Dec 2026)

Research, not legal advice. Tags: [src] = fetched/searched this session (URL given); [bg] = background knowledge, NOT re-verified this session; [inference] = my reasoning. Primary FDA PDFs could not be text-extracted via fetch; FDA statements below come from law-firm summaries of the 6 Jan 2026 guidance unless marked. Verify against the primary text before relying.

## 0. Bottom line
- The line is INTENDED USE (what Waldo says and does), not the sensor or the model. Disease/condition references, diagnostic framing, clinical thresholds, "abnormal" labels, and treatment/dosing advice push a feature to device status in every region.
- 2026 is the most permissive US moment in years: FDA reissued General Wellness (6 Jan 2026) and CDS guidance, and in June 2026 said it will not enforce against WHOOP BPI "as modified". Do not bank on it staying so; guidance is non-binding and enforcement-discretion.
- Waldo's core (capacity score, day planning, "you slept 5h, protect the morning") is general wellness in US/UK/EU/India [inference]. The red zone is anything that names AFib/hypertension/diabetes, interprets ECG/BP/glucose against clinical thresholds, or tells the user what to do about a condition.
- The biggest non-device exposure is privacy: FTC HBNR, WA MHMDA, GDPR Art 9, DPDP, and Apple 5.1.2/5.1.3 for sending health data to cloud LLMs.

## 1. United States

### 1.1 FDA General Wellness (final guidance reissued 6 Jan 2026, supersedes 2019)
- Issued as final without draft/comment. [src] https://www.cov.com/news-and-insights/insights/2026/01/fda-issues-revised-guidance-on-general-wellness-products ; https://www.kslaw.com/insights/articles/fda-updates-general-wellness-and-clinical-decision-support-guidance-documents ; FDA page: https://www.fda.gov/regulatory-information/search-fda-guidance-documents/general-wellness-policy-low-risk-devices (PDF https://www.fda.gov/media/99809/download, not text-read)
- Two categories (2019 structure retained [bg]): (1) claims only about general wellness (weight, fitness, sleep, stress, mental acuity); (2) claims relating to disease prevention/management where the disease is widely accepted as influenced by lifestyle and the product is low risk. Plus low-risk (non-invasive, not implanted, no significant safety risk).
- New in 2026 [src, King & Spalding / Loeb / Ropes]: a section on non-invasive physiologic sensors (BP, glucose, HRV, etc.). Enforcement discretion if: non-invasive; not for diagnosing/treating disease; not a substitute for a cleared device; not intended to prompt clinical action; no values that mimic clinical measurement unless validated. A wrist wearable outputting sleep, pulse rate and BP is eligible if claims are only wellness and no disease named.
- Notifications may say a healthcare professional evaluation "may be appropriate" but must not name a disease/condition, call output abnormal/pathological/diagnostic, give clinical thresholds or treatment advice, or provide ongoing alerts for disease management.
- Invasive/minimally invasive glucose (microneedle) stays out even with wellness claims. Non-invasive CGM-like estimation is not the issue for Waldo; Waldo only reads a user's own CGM data (a cleared device's output) and interprets it.
- Guidance does not directly address AI; commentators think it indirectly helps AI layered on wellness-wearable data. [src Cov] Still [inference]: an LLM that says "your glucose pattern suggests prediabetes" is diagnostic by its own claim.

### 1.2 Clinical Decision Support (CDS) guidance, updated Jan 2026
- Section 520(o)(1)(E) of FD&C Act four criteria for non-device CDS; criterion 1: software must not acquire/process/analyze a medical image or a signal from an IVD or pattern/signal from a signal acquisition system (ECG, wearable streams). [bg] Wearable ECG/HRV/AFib analysis is therefore NOT eligible for the CDS carve-out. Criterion 3 relates to HCP users; the CDS carve-out is for health care professionals, not patients/consumers. [bg]
- 2026 change [src King & Spalding]: enforcement discretion for single-recommendation outputs; automation-bias discussion moved to criterion 4; time-critical decisions still not suited.
- Takeaway [inference]: CDS is not a route for Waldo, a consumer product that analyses wearable signals. Waldo's route is general wellness, or clearance.

### 1.3 Digital Health Policy Navigator, enforcement-discretion categories
- FDA tool at https://www.fda.gov/medical-devices/digital-health-center-excellence/device-software-functions-including-mobile-medical-applications [bg URL, not fetched]. Enforcement-discretion categories in the Mobile Medical Apps guidance: apps that help patients self-manage a disease without specific treatment suggestions, provide simple tools to organise/track health info, provide easy access to reference info, help patients document/communicate with providers, perform simple calculations, enable communication with providers. [bg]
- Medication reminders: tracking/reminding without dosing advice is in the "simple tools/self-management" category [bg]; dosing recommendations are not.

### 1.4 Enforcement examples
- WHOOP Blood Pressure Insights (BPI): FDA warning letter 14 Jul 2025 (CMS# 709755): unapproved device; "medical-grade" claims and BP-for-hypertension framing evidenced intended use. https://www.fda.gov/inspections-compliance-enforcement-and-criminal-investigations/warning-letters/whoop-inc-709755-07142025 [src]. WHOOP publicly contested FDA's authority. [src CNBC via NBC New York]
- Follow-up letter dated 17 Jun 2026: FDA states that, based on changes WHOOP made to BPI and its labelling and consistent with the updated General Wellness guidance, it does not intend to enforce device requirements for BPI as modified. [src, search snippet of https://fda.gov/inspections-compliance-enforcement-and-criminal-investigations/warning-letters/whoop-inc-709755-06172026 ; direct fetch returned 404, full scope of changes NOT verified]
- Lesson [inference]: what flipped it was wording/labelling and no disease reference, not the sensor. Companies' own marketing words define intended use. Ref commentary: Mintz https://www.mintz.com/insights-center/viewpoints/2791/2025-07-21-fda-warning-letter-reminds-industry-wellness-claims-only ; Arnold & Porter https://www.arnoldporter.com/en/perspectives/advisories/2025/09/fda-warning-letter-to-fitness-wearable-sponsor
- Older letters [bg]: 2014 23andMe; 2011-2015 apps claiming BP/vital signs from phone sensors; Biosense (mobile ECG app) etc.

### 1.5 FTC Health Breach Notification Rule (16 CFR 318), amended 2024
- Final rule announced 26 Apr 2024, FR 30 May 2024, effective ~29 Jul 2024. https://www.federalregister.gov/documents/2024/05/30/2024-10855/health-breach-notification-rule [src]
- Covers non-HIPAA health apps and similar tech; "breach of security" includes unauthorised disclosure (e.g. to ad platforms), not just hacks; notice must name third parties that acquired data. [src]
- Cases: GoodRx (2023, first HBNR case; $1.5M per FTC; one outlet said $1.7M), Premom/Easy Healthcare (HBNR), BetterHelp ($7.8M refunds, FTC Act), Flo Health (affirmative-consent order, FTC Act). [src search summaries; check amounts at FTC]
- Waldo implication: sending health data to Anthropic/OpenAI is a disclosure. It is lower risk if the provider is a processor/service provider under contract, no retention/training, and the user consents, but [inference] it must be described accurately in the privacy policy; any use for ads/analytics SDKs with health data is the danger area (Flo/GoodRx pattern).

### 1.6 HIPAA
- Applies only to covered entities (providers, plans, clearinghouses) and their business associates. [bg] A consumer app taking data directly from a user's wearable is typically neither. It becomes a BA if a provider/plan engages Waldo to handle PHI for them. Hence FTC + state law fill the gap. [bg; inference on Waldo]

### 1.7 State law
- Washington My Health My Data Act: consent for collection and separate consent for sharing, private right of action via WA CPA, covers non-residents whose data is collected in WA. First suit Maxwell v. Amazon (W.D. Wash., filed 10 Feb 2025). [src Orrick/Proskauer: https://www.orrick.com/Insights/2025/02/First-Lawsuit-Filed-Under-Washingtons-My-Health-My-Data-Act]. Also Nevada SB 370 and Connecticut health-data provisions [bg].
- CCPA/CPRA: health data is "sensitive personal information"; consumers can limit its use beyond what is necessary to provide the service; notice at collection. [bg, not fetched this session]. Many other states' comprehensive laws require opt-in consent for sensitive data (incl. health) [bg].
- AI-in-mental-health laws: Illinois WOPR Act (signed 4 Aug 2025) bars AI therapy/therapeutic decision-making, fines up to $10k/violation, self-help and peer support outside; Nevada AB 406 similar; Utah requires AI-disclosure. [src https://hklaw.com/en/insights/publications/2025/08/new-illinois-law-restricts-use-of-ai-in-mental-health-therapy]

## 2. EU / UK

### 2.1 MDR and software
- Software is a device if the manufacturer intends it for a medical purpose in MDR Art 2(1): diagnosis, prevention, monitoring, prediction, prognosis, treatment of disease. MDCG 2019-11 (Rev.1 2025 [bg]) explains qualification; software that merely stores, communicates or does simple search isn't; software that processes data for a medical purpose is. [bg, not fetched]
- Rule 11 (Annex VIII): software providing information for diagnostic/therapeutic decisions is class IIa at least; IIb if decisions could cause serious deterioration; III for death/irreversible deterioration; software monitoring vital physiological parameters is IIa, IIb if variations could place patient in immediate danger. [bg] So AFib detection, BP-trend-for-hypertension, glucose interpretation are IIa/IIb: notified body, QMS (ISO 13485), clinical evaluation, cost in the 6-figure euro range and 12-24 months [inference].
- Wellness/lifestyle: outside MDR if no medical intended purpose; the MDR does not list "wellness" but intended-purpose test applies. [bg]

### 2.2 EU AI Act
- Medical-device software needing notified-body conformity assessment is high-risk via Art 6(1) / Annex I (MDR). Annex III covers other high-risk uses. [bg]
- Timing: original 2 Aug 2026 (Annex III) / 2 Aug 2027 (Annex I). Digital Omnibus on AI agreed/adopted 2026: Annex I systems (incl. medical devices) pushed to 2 Aug 2028 backstop (Annex III to 2 Dec 2027 per most summaries [bg]); dates float with standards availability; special mechanism to reduce MDR double regulation. [src https://www.gibsondunn.com/eu-ai-act-omnibus-agreement ; https://fpf.org/blog/the-ai-act-implementation-timeline-what-changes-under ; one source says original schedule applies until amendments enter into force: confirm OJ publication]
- Wellness Waldo is not Annex I high-risk. Art 50 transparency (telling users they interact with AI) applies from Aug 2026 [bg]; AI literacy (Art 4) already applies since Feb 2025 [bg]. Emotion recognition in workplace/education is prohibited (Art 5); not a Waldo feature unless inferring emotion from calendar/mail in a workplace context [inference, flag].

### 2.3 GDPR
- Health data (incl. wearable-derived data that reveals health) is Art 9 special category; explicit consent (Art 9(2)(a)) is the practical basis; DPIA mandatory (Art 35) for large-scale special-category data and new tech; automated decisions with significant effects Art 22; transfers to US providers need SCCs/DPF; processor contracts with LLM vendors (Art 28). [bg; statute text at eur-lex 2016/679]
- European Health Data Space Reg (EU) 2025/327: in force 25/26 Mar 2025; general application 26 Mar 2027; secondary-use chapter 2029. [src https://www.eumonitor.eu/9353000/1/j9vvik7m1c3gyxp/vmlg5gptv7zp] EHR-system and wellness-app labelling provisions: the Regulation includes voluntary labelling of wellness apps that claim EHR interoperability [bg, not verified this session]. Not a barrier for Waldo at launch [inference].

### 2.4 UK
- MHRA Software and AI as a Medical Device Change Programme (roadmap, 2023). [src https://www.gov.uk/government/publications/software-and-ai-as-a-medical-device-change-programme] Government accepted National Commission on AI in healthcare recommendations (6 Oct 2026); PCCP draft guidance due Dec 2026; implementation roadmap Spring 2027; no immediate legal change. [src https://www.gov.uk/government/publications/government-response-to-the-national-commissions-recommendations-on-the-regulation-of-ai-in-healthcare/government-response-to-the-national-commissions-recommendations-on-the-regulation-of-ai-in-healthcare] UKCA/CE recognition of CE marks continues [bg]. UK GDPR/DPA 2018 mirror GDPR Art 9; Data (Use and Access) Act 2025 [bg].

## 3. India
- Medical Devices Rules 2017 (under Drugs and Cosmetics Act): classes A-D by risk. CDSCO draft guidance on Medical Device Software 21 Oct 2025; final guidance reportedly circular 21 Jul 2026 (Doc CDSCO/MD/GD/MDSW/01/2026), SaMD classified by intended use under existing rules, SiMD follows hardware class. [src https://www.cdsco.gov.in/opencms/export/sites/CDSCO_WEB/Pdf-documents/Guidance-document-on-Medical-Device-Software-under-MDR-2017.pdf ; https://corporate.cyrilamarchandblogs.com/2026/01/medical-device-as-software-has-cdsco-guidance-changed-the-rules/ ; https://www.emergobyul.com/news/india-cdsco-finalizes-guidance-medical-device-software] Final text NOT verified. Wellness carve-out: not addressed in sources found; [inference] same intended-use logic.
- DPDP Act 2023 + DPDP Rules 2025 (notified 13/14 Nov 2025; GSR 777(E) [src: https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf]): Rules 1,2,17-21 immediate; Rule 4 consent managers at 12 months (~Nov 2026, now passed); Rules 3, 5-16, 22, 23 at 18 months (~13 May 2027). [src Legal500/Yourstory/Mondaq summaries, one conflicting source]. The Act has no separate "sensitive data" class [bg]; notice + consent, children's data, breach notice, cross-border transfer allowed except to restricted countries [bg]. Health data still a heavier-risk category in practice; Significant Data Fiduciary designation possible [bg].
- ICMR Ethical Guidelines for Application of AI in Biomedical Research and Healthcare (2023) [bg, not fetched]: research/clinical focus, consent, accountability; not binding on a consumer wellness app unless it does research.

## 4. Platform rules
- Apple (fetched 8 Dec 2026, https://developer.apple.com/app-store/review/guidelines/) [src]:
  - 1.4.1: apps claiming to measure BP, glucose, SpO2, temperature using only the device sensors are not permitted; accuracy claims need disclosed methodology; remind users to check with a doctor; regulatory clearance docs if any.
  - 5.1.2(i): must clearly disclose where personal data is shared with third parties, including third-party AI, and get explicit permission.
  - 5.1.3: health data not used/disclosed for advertising, marketing, or use-based data mining except to improve health management/research with permission; no personal health information in iCloud; no false data to HealthKit. 5.1.2(vi) HealthKit data not for marketing/advertising/data mining, including by third parties.
  - [inference] Sending HealthKit data to an LLM provider to serve the user's own request is "improving health management" with explicit AI-sharing consent; the provider must not retain/train on it. The 7 Dec owner ruling (disclose only) matches this.
- Google Play (https://support.google.com/googleplay/android-developer/answer/16679511) [src]: Health apps declaration; non-medical apps must state they are not a medical device and don't diagnose/treat; medical device apps must be declared with proof of approval; prominent disclosure and privacy policy. Health Connect: sensitive user data under User Data policy, permitted use-cases only, additional rules (Mar 2025 update for health records) [src https://support.google.com/googleplay/android-developer/answer/12991134]; AI/LLM-specific restrictions not found in sources, check the Health Connect FAQ and User Data policy directly.

## 5. Feature x region table
Green = wellness/no device regulation if worded as below; Amber = possible with tight wording or extra process; Red = regulated device/clearance needed (or prohibited). US / EU / UK / India. [inference on all cells; backed by sources above where cited]

| Feature | US | EU | UK | India | Notes |
|---|---|---|---|---|---|
| Readiness/capacity score | Green | Green | Green | Green | Must not claim medical accuracy or diagnose. Show inputs. |
| Day planning around energy | Green | Green | Green | Green | Lifestyle advice only. Core use case. |
| HRV/sleep/RHR trends, "slept less than usual" | Green | Green | Green | Green | Descriptive, personal baseline. |
| BP trends from a cuff/wearable the user owns (no disease words) | Amber (2026 guidance allows for non-invasive wellness estimates; Waldo only relays) | Amber (BP monitoring for medical purpose = IIa) | Amber | Amber | Do not name hypertension, no thresholds like 140/90, no "abnormal". |
| Flagging possible AFib / irregular rhythm | Red | Red (Rule 11) | Red | Red | Detection of a named condition. Relay a cleared device's own notification instead. |
| Restating Apple's cleared AFib/hypertension/sleep-apnea notification | Amber | Amber | Amber | Amber | Quote the source device's notice, add no interpretation. [inference] |
| ECG interpretation | Red | Red | Red | Red | Signal analysis for medical purpose. |
| CGM glucose interpretation | Amber/Red | Red | Red | Red | Quoting numbers and planning meals = ok; "you are trending diabetic" = red. FDA 2026 wellness exclusion covers invasive sensing; Waldo reads a third-party cleared device. |
| "Consider seeing a doctor" | Amber | Amber | Amber | Amber | Only generic ("a professional evaluation may be appropriate"), no disease named, no abnormal/threshold label (FDA 2026). Safety-net duty may argue for it when user reports severe symptoms; crisis/emergency text is separate. |
| Medication reminders | Green | Amber | Amber | Amber | User-entered schedule only; no dosing advice, no interaction checks (those = device). EU/UK/IN stricter on software that "manages" treatment [inference]. |
| Mental-health support | Amber (state AI-therapy laws: IL, NV) | Amber | Amber | Amber | Wellness check-in/journaling ok; no "therapy", "treat", "diagnose" depression; crisis line escalation. |
| Menstrual cycle predictions | Amber | Amber/Red if contraception | Amber/Red | Amber | Fertility tracking for awareness is wellness; "natural contraception" = clearance (Natural Cycles was cleared via De Novo [bg]). Highest privacy sensitivity (Flo, Premom, post-Dobbs). |
| Sending health data to LLM providers | Amber (privacy, not device) | Amber (Art 9 + DPIA + SCCs) | Amber | Amber (consent notice) | Needs explicit consent, no ad use, provider contract with no training/retention, accurate policy; Apple 5.1.2(i). |
| Health claims in marketing ("medical-grade", "detects") | Red | Red | Red | Red | WHOOP letter hinged on this. |

### Safe wording (examples)
- Capacity score: "Your capacity today is 62, based on your sleep, HRV and recent load, compared with your own normal. It's a planning aid, not a medical measure."
- Planning: "You slept 5h 10m, which is below your usual. I'd keep your 2pm deep-work block and move the late call."
- Doctor: "If this keeps happening or worries you, it may be worth a professional evaluation." Never: "possible AFib", "high blood pressure", "abnormal ECG", "see a cardiologist".
- Cleared device notice: "Your Apple Watch reported a notification. Open the Health app for details; I'm not able to interpret it."
- Meds: "Reminder: you set 8am for your tablet." No "take double", no "safe with alcohol".
- Mental: "That sounds like a rough week. Want to plan lighter days? If you feel unsafe, [crisis line]. I'm not a therapist."
- Cycle: "Your tracked cycle suggests your period may start around Friday. This is an estimate, not contraception."
- LLM disclosure: "To answer you, Waldo sends your health data to our AI providers (Anthropic, OpenAI) under contract: they may not use it for ads or to train models. You can turn this off."
- Global disclaimer: "Waldo isn't a medical device and doesn't diagnose, treat, cure, or prevent any condition." (Google Play requires this style; Apple asks to remind users to consult a doctor.)

## 6. Precedent
- WHOOP: marketed BPI as "medical-grade"/hypertension-adjacent; FDA warning letter Jul 2025; modified labelling and FDA stands down Jun 2026 [src above]. Separately WHOOP got FDA clearance for ECG (Heart Screener, "MG") in 2025 [bg]: cleared feature for AFib, wellness for the rest, a dual-track model.
- Apple: hypertension notifications FDA-cleared Sep 2025 (510(k) per reports, PPG-based, validation of ~2,000 patients) [src https://www.macrumors.com/2025/09/12/apple-watch-hypertension-alerts-fda-clearance/ ; https://9to5mac.com/2025/09/11/apple-watch-hypertension-alerts-feature-receives-fda-clearance/]; sleep apnea notification cleared Sep 2024, AFib History cleared 2022, ECG cleared 2018 [bg; pathway not verified]. Strategy: clear each clinically named detection; leave sleep scores etc. as wellness.
- Oura: published blog welcoming Jan 2026 guidance; CEO called for a "digital health screener" middle category [src https://ouraring.com/blog/new-fda-guidance/]; Symptom Radar/ cardiovascular-age = wellness framing [bg].
- Ultrahuman, Bevel, Function Health: not found in sources this session. [bg/inference] Ultrahuman/Bevel keep wellness framing (scores, recovery, "readiness"); Function Health sells clinician-ordered lab tests via partner labs with physician oversight (a services model, not SaMD); verify before citing.
- Wellness-score precedent: readiness/recovery/strain scores from WHOOP, Oura, Garmin, Fitbit have never drawn FDA action [bg].
- Privacy precedent: Flo (affirmative consent), GoodRx (HBNR), BetterHelp ($7.8M), Premom, Maxwell v. Amazon [src].

## 7. What each side costs
- Wellness: no premarket review; obligations are truthful claims (FTC Act s5), privacy law, platform disclaimers, vigilance about wording across app, marketing, LLM output and support replies. Risk is retrospective (warning letter, FTC order, state AG, class action).
- Device (US): 510(k)/De Novo, QMS (21 CFR 820/QMSR), clinical validation; typical 6-18 months and six-to-seven figures USD [inference]. EU: MDR IIa/IIb notified body + AI Act high-risk (2028 backstop) [inference on cost]. UK: UKCA/CE route. India: CDSCO licence by class.
- Recommendation [inference]: ship wellness-only; add an output guard that blocks disease names/thresholds in LLM replies to health outputs (a scenario test per the repo's rules); relay cleared-device notices verbatim; defer AFib/BP-flagging as its own regulatory project; make the consent screen and privacy policy name Anthropic/OpenAI.

## 8. Unverified / gaps
FDA primary text of 2026 GW and CDS guidance; full WHOOP June 2026 letter; MDCG 2019-11 and Rule 11 text; GDPR text; CCPA SPI; ICMR; Natural Cycles/Oura/Ultrahuman/Bevel/Function status; Health Connect AI-specific restrictions; AI Act Official Journal publication of the omnibus; FDA Digital Health Advisory Committee on generative AI mental health (Nov 2025) not checked.
