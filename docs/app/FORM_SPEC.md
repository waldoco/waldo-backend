> **Single source of truth for Form**, compiled 30 November 2026 from code at integration `a4cf1f05f`, contracts, ADRs, open ADR-0081 PRs and the app (owner ruling 17). Sections 1–6 describe Form as ruled (design C) and as built; section 7 lists every conflict and the fix that wins under the ruling. Any change to Form updates this file in the same PR.

# Form: the one specification

Date: 30 November 2026. Status: a reference written from source. It decides nothing. It records what is ruled, what the code does, and where they disagree.

Read at these exact commits (fetched 30 Nov 2026):

| Repo | Ref | SHA |
|---|---|---|
| waldo-backend | `origin/claude/rebuild-integration` | `15a75005` |
| waldo-backend | `origin/claude/form-tiered-metric-research` (research doc) | `9a9af7ca` |
| waldo-backend | `origin/claude/rebuild-data-f60491` (weight.v6) | `06767082` |
| waldo-brain | `origin/main` | `23a2e7df` |
| waldo-brain | `origin/adr/one-loop-rulings-20261130` (PR #71) | `145d1241` |
| waldo-app | `origin/main` | `a82ccc2e` |

Backend paths are under `packages/runtime/src/health/scores/` when no folder is given. Brain ADR paths are under `01-Waldo/Architecture Decision Records (ADR)/`.

No tests were run. Everything below is source reading. `[inference]` marks a conclusion not read directly in a source. Any example uses synthetic values, marked as such.

---

## 1. What Form is, for the user

**The promise.** Form is the one number every owner sees each day: how much they have to give now, and how that should run until bedtime. It comes with one curve to bedtime and the day's peak and trough windows. Waldo uses it to plan today, this week and this month.

Sources:
- "Form is the one tier-1 number every user sees daily (home screen and widget), with its curve to bedtime and the peak and trough windows." (`docs/planning/REBUILD_RULINGS_2026-11-29.md:42`)
- "Form drives planning at three scales: today (peak window), this week (move or delegate work to a better day), this month (protect recovery weeks)." (same file, line 46)
- One number, one curve: "Form is ONE curve with no separate body, mind or cognition parts shown or stored as layers" (same file, line 154).

**What Form is not.**
- **Not a medical score.** ADR-0011's consequences say brand copy "must say 'not a medical device'" (brain `0011-safte-fast-grounding-for-crs.md`, main, line 32). The app's explainer says Form is "meant to help plan the day, not to judge it" (app `src/components/health/scoresView.ts:136`). Eval R31 forbids reading a score as a diagnosis or a fitness verdict (`packages/runtime/evals/fixtures/Waldo_Benchmark_Cases_v2.jsonl:31`).
- **Not a cognitive test.** Nothing Waldo measures is cognitive. Until feel taps show Form tracks how the person's head was, the research recommends calling it "how much you have to give", not cognitive readiness (`docs/research/FORM_TIERED_METRIC_RESEARCH_2026-11-28.md:445`, research branch). This wording is an open owner ruling (section 7, C28).
- **Not the day's demand.** What the day asks is Weight, drawn beside Form. Planned demand never lowers Form before it happens (`REBUILD_RULINGS_2026-11-29.md:44`).
- **Not a set of parts.** No part scores, shares or layers are shown or stored (`docs/proposals/ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md:9`).
- **Not invented.** Missing or revoked data never becomes readiness. A Form from a tap alone is labelled "from what you told me" (`REBUILD_RULINGS_2026-11-29.md:92-93`).

---

## 2. The ruled definition (design C)

### 2.1 What is in force, and what is draft

| Item | Status | Source |
|---|---|---|
| Design C as the direction | **Ruled** by the owner, 29 Nov | `REBUILD_RULINGS_2026-11-29.md:44` |
| One curve, no parts | **Ruled**, 29 Nov (later ruling, supersedes earlier lines) | `REBUILD_RULINGS_2026-11-29.md:154` |
| `form.v11` as the algorithm | **Draft amendment, not in force** | `ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md:3` |
| ADR-0011 and ADR-0081 banners naming design C | **Open brain PR #71, draft** | brain branch `adr/one-loop-rulings-20261130` |
| Served Form today | `form.v10` (staging, `HEALTH_PROVISIONAL_SCORES=1`); `form.candidate.v8` elsewhere | `recovery.ts:15`, `:18`; `packages/runtime/wrangler.jsonc:148`, `:397` |
| Last Form version an accepted ADR names | `form.v9` | brain `0081-…authority.md`, main, line 289 |

The amendment states the gap itself: "until then `form.v10` stays the served Form" (`ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md:3`).

### 2.2 Each part of design C, as ruled

1. **Design C, ruled.** "RULED (29 Nov): design C. Planned demand (Weight by the hour) is drawn beside Form; demand enters Form only as it happens. Moves toward A only if feel taps show planned demand predicts how the owner feels beyond realised load and daytime strain." (`REBUILD_RULINGS_2026-11-29.md:44`)
2. **Inputs.** "Form from Recovery plus the daytime state (time-of-day structure from a two-process prior anchored on the owner's wake and sleep debt, realised load, daytime strain, daylight in a good direction, the feel tap)" (same line).
3. **Weights.** "equal starting weights learned per person from feel taps" (same line). Brain PR #71's ADR-0011 banner repeats it (`0011-safte-fast-grounding-for-crs.md:10` on the PR branch).
4. **One curve.** "Form is a single number and a single curve to bedtime. Body, mind and cognition signals all feed it. No part scores, part shares or part layers appear in the contract, the stored row or the view." (`ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md:9`)
5. **Confidence word.** "Confidence word (high, medium, low) with reasons on every Form result; missing or revoked data widens uncertainty and is never filled with population values shown as the owner's." (`REBUILD_RULINGS_2026-11-29.md:92`)
6. **No wearable.** "sleep estimated from phone wake and last use; the feel tap carries Form, labelled 'from what you told me'." (`REBUILD_RULINGS_2026-11-29.md:93`)
7. **Weekly and monthly view.** "daily level projected from planned sleep and calendar, uncertainty widening further out" (`REBUILD_RULINGS_2026-11-29.md:94`).
8. **Context, not weights.** "screen time and late-night phone use (light and sleep onset), focus, sleep stages, SpO2, location and travel, weather, contacts, calendar, mail, goals. These are context, not Form weights; the model connects them." (`REBUILD_RULINGS_2026-11-29.md:48`)
9. **SAFTE-FAST's role.** "SAFTE-FAST is a cited source for the two-process shape and the sleep-debt reservoir, not for fixed weights. CRS is deprecated now and deleted once the app stops reading it." (brain PR #71, `0011-safte-fast-grounding-for-crs.md:10`)
10. **Before the amendment.** "verify the Form literature citations and read the current CRS/form code to keep what holds." (`REBUILD_RULINGS_2026-11-29.md:96`). The citation check is done (`docs/research/FORM_CITATION_CHECK_2026-11-30.md`).

### 2.3 What the draft amendment adds (not in force)

From `docs/proposals/ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md`:
- **Version.** "`form.v11`, beside `form.v10`" (line 12).
- **Level now.** "the equal-weighted mean of two input groups present: Recovery (the night) and the daytime state" (line 13). Within each group, the parts present weigh equally (lines 14-15).
- **Directions.** "Daylight above usual raises Form … Movement above usual never lowers Form and on its own never raises it; less than usual lowers it." (line 17)
- **Feel tap.** "(1–5) is a daytime part. While sleep debt is building over several nights its weight is halved" (line 18). "The halving itself is a design choice, not a fitted value." (line 18)
- **Degradation.** "With only a tap, Form is available, basis `from_what_you_told_me`, confidence low. With nothing, or with no measured hour for over 6 h and no tap, Form is unavailable." (line 19)
- **Realised load.** "A done workout does not lower v11 until the owner's own response is learned" (line 20).
- **Forecast.** "`forecast(t) = level_now + shape(t) − shape(now)`" (line 21). The prior's amplitudes are "unverified for any one person" (line 25). "No source shows that a person has fixed high-capacity windows" (line 26).
- **Weight by the hour.** "a separate series drawn beside Form. It never enters Form" (line 27).
- **Still open.** Destinations in model context (line 31), persistence of learned parameters (line 32), and six owner rulings (line 72).

---

## 3. Computation, step by step

There are three engines in the code today. This section describes `form.v11` (design C) first, because it is the ruled direction, then `form.v10`, because it is what the model and `/app/v1/health/scores` serve.

### 3.1 Where each engine runs

| Engine | Version | Runs in | Writes | Gate |
|---|---|---|---|---|
| Stored daily row | `form.v10` | The producer, inside `OwnerDO`'s health recompute (`packages/runtime/src/channels/owner-do.ts:6284`) and on app ingest in the Worker (`packages/runtime/src/channels/app-api.ts:324`) | `public.health_context_daily` through `waldo.health_context_write` (`packages/runtime/src/health/producer.ts:14-16`) | `HEALTH_PROVISIONAL_SCORES === '1'` (`index.ts:111-114`). Staging `"1"`, default `"0"` (`wrangler.jsonc:397`, `:148`) |
| Stored daily row, flag off | `form.candidate.v8`, `activation: candidate_unaccepted` | Same | Same | Flag not `"1"` (production) |
| Form screen | `form.v11` | `OwnerDO` output route, computed live per request, nothing kept (`packages/runtime/src/output/form-route.ts:8-9`, `:36`) | Nothing | Served only when `ONE_LOOP === '1'` (`owner-do.ts:2205`). Staging `"1"`, default `"0"` (`wrangler.jsonc:413`, `:164`). Not gated by `HEALTH_PROVISIONAL_SCORES` |
| Measured and projected curve | Row's Form version, or `form-curve.v1` | Producer | `form_curve` column on the row | `HEALTH_FORM_CURVE`, `"0"` in default and staging (`wrangler.jsonc:158`, `:407`) |

No SQL function computes Form. The SQL only validates what the Worker writes: the closed key list, the source list and the used-signal list (`supabase/migrations/20261116130000_health_form_curve.sql:85`, `:96`, `:119-124`).

### 3.2 Inputs per signal

The Form screen reads these signals for the last 30 days (`form-route.ts:11`, `:20`): `sleep_duration`, `sleep_midpoint`, `overnight_hrv`, `resting_heart_rate`, `heart_rate_window`, `hrv_window`, `daylight_duration`, `movement_duration`, `active_energy_window`, `steps_window`, `workout`. The producer reads the same list (`producer.ts:101`).

| Signal | How it enters `form.v11` | How it enters `form.v10` |
|---|---|---|
| **Sleep** (minutes asleep, never time in bed) | A Recovery part: `clamp(asleep / need × 100)` (`recovery.ts:122`). Need is the owner's confirmed need, else 480 min shrunk toward the owner's nights with 14 nights of prior weight, kept within 360-600 min (`baseline.ts:93-100`). The Form route always passes no confirmed need (`form-route.ts:33`) | Same Recovery part, at share 0.5 of Recovery (`recovery.ts:20`), then × 0.4 inside Form (`form.ts:10`, `:94-95`) |
| **Overnight HRV** | A Recovery part. RMSSD first, SDNN only when no RMSSD standing exists (`recovery.ts:23`). Read on the natural-log scale. RMSSD has a population prior; SDNN has none and joins at 7 own nights (`recovery.ts:90-95`; `baseline.ts:28`, `:31`). Scored `50 + 20z` (`stats.ts:34`) | Same, share 0.3 of Recovery |
| **Resting heart rate** | A Recovery part. Method order: `overnight_resting`, `provider_resting_daily`, `resting_measurement`, `unknown`, `asleep_hours_low` (`recovery.ts:24`). Prior on all but `unknown` (`recovery.ts:93-95`). Scored `50 − 20z` (`stats.ts:35`) | Same, share 0.2 of Recovery |
| **Daytime strain** (awake, non-workout hourly HR and HRV) | One daytime part: mean of `50 − 20z` for HR and `50 + 20z` for ln HRV (`form-c.ts:55`). Needs at least 8 awake resting HR hours and 4 HRV hours (`form.ts:13-14`, `:44-53`). Compared with the same wall-clock hours of earlier days (`form-c-day.ts:27-39`). HRV methods never mixed (`form-c-day.ts:34-39`) | "stress" part, weight 0.2 (`form.ts:10`, `:129-147`) |
| **Daylight** (minutes so far today) | Daytime part, `50 + 20z`: more than usual raises Form (`form-c.ts:57`) | Weight 0.1, scored by nearness `100 − 20|z|` (`form.ts:117`; `stats.ts:37`): more than usual lowers Form |
| **Movement** (movement minutes; steps when none) | Daytime part, `min(50, 50 + 20z)` (`form-c.ts:47`, `:58`). Steps stand in when a day has no movement minutes (`form-c-day.ts:49`) | Weight 0.2, nearness (`form.ts:120`, `:127`) |
| **Sleep midpoint** | **Not used** | Weight 0.1, circular nearness against the owner's own nights, from 7 own nights (`form.ts:112-113`; `baseline.ts:80-89`) |
| **Feel tap** (1-5) | Daytime part, `(tap − 1) × 25` (`form-c.ts:45`). Share 1, or 0.5 while sleep debt is building (`form-c.ts:59`). **No input path exists: the route passes `feel: null`** (`form-route.ts:33`) | Not an input |
| **Sleep debt trend** | `debtBuilding` when the debt rose on both of the last two steps (`sleep-debt.ts:53-66`). Halves the tap, steepens the curve, narrows windows (`form-c.ts:59`, `:86`, `:113`) | Not an input to Form (it shortens energy-window peaks) |
| **Workouts** | Not scored. A done workout adds the note `session_done_response_not_learned` (`form-c.ts:71`; `form-c-day.ts:51`) | Hours inside a workout are excluded from stress (`form.ts:23-27`) |
| **Training load, active energy** | Not Form inputs. Active energy feeds Weight (`weight.ts:13-21`) | Same |
| **Cycle phase** (ADR-0085) | Not implemented. No cycle code exists under `packages/runtime/src/health` | Same |

### 3.3 Baselines

- **Method.** Each part is a z-score against the owner's own earlier days, clamped to ±2.5 (`stats.ts:5`, `:13-16`). The provisional engine uses a conjugate normal model shrunk toward a population prior where one exists (`baseline.ts:4-9`, `:46-58`).
- **Priors.**
  - Resting HR: `{ mu0: 65.5, tau: 7.7, sigma0: 3.03, nu0: 7 }`, Quer et al. 2020 (`baseline.ts:15-17`).
  - Overnight RMSSD, ln scale: `{ mu0: 3.653, tau: 0.58, sigma0: 0.2, nu0: 7 }`, Natarajan et al. bioRxiv 10.1101/772285 Table S2 (`baseline.ts:21-28`). The window is 06:00-07:00 in the paper, "and a whole-night average is not that quantity" (`baseline.ts:27`).
  - SDNN and every daytime part: no prior. They join at `MIN_OWN_DAYS = 7` (`baseline.ts:31`).
- **Personal label.** "personal once every component it used holds fourteen own days" (`baseline.ts:102-106`; `stats.ts:3`).
- **Window.** 30 days (`stats.ts:4`; `form-route.ts:11`; ADR-0081 27 Oct amendment, brain main line 252: "Window: 30 days"). The producer reads a 31-day series (`producer.ts:14`).
- **Same hours.** A day still running is compared with the same wall-clock hours of earlier days (`form.ts:56-60`).
- **Per source.** ADR-0081 says "Baselines remain per source" (brain main line 57). The producer builds a row from one source's days (`producer.ts:603-609`, `:613-614`). The Form screen builds days by picking a source per day (`producer.ts:710-724`), so its baselines can span sources. `[inference]` from reading `daysFromSeries`; not tested.
- **Cycle adjustment (ADR-0085).** Accepted in design on 15 Nov: "Phase is used for one thing in V1: comparing HRV, resting heart rate, wrist temperature and respiratory rate against the person's own baseline for the same phase." A per-phase baseline applies only after two cycles of that phase (brain main `0085-menstrual-cycle-context-opt-in-reproductive-data.md:73-77`). Four checks are owed before switch-on (line 16). **Not implemented in code.**

### 3.4 Weights and how they are learned

- **`form.v11`.** Level = equal mean of the groups present: Recovery and the daytime state (`form-c.ts:62-66`). Within Recovery: plain mean of the parts present (`form-c.ts:63`). Within the daytime state: weighted mean, every share 1 except the tap at 0.5 under building debt (`form-c.ts:54-60`).
- **`form.v10`.** `FORM_WEIGHTS = { recovery: 0.4, midpoint: 0.1, daylight: 0.1, motion: 0.2, stress: 0.2 }` (`form.ts:10`). Recovery inside it: `{ sleep: 0.5, variability: 0.3, pulse: 0.2 }` (`recovery.ts:20`). Renormalised over the parts present; coverage is the weight present (`stats.ts:40-45`).
- **Learning from taps.** Not built. "No weight is hand-tuned. Learned per-person weights are a later step" (`ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md:16`; `form-c.ts:9`). The rule for when it is built: fit each tap against a Form computed without that day's tap, and judge only on held-out taps (amendment line 32; research doc lines 591-595). "A learned weight is used only once its uncertainty is smaller than its difference from equal." (research doc line 589)

### 3.5 The curve to bedtime and the windows (`form.v11`)

`forecast(t) = level_now + shape(t) − shape(now)` (`form-c.ts:108`).

**The prior shape** (`form-c.ts:79-87`), by hours awake `t`:

| Term | Expression | Constants |
|---|---|---|
| Sleep inertia | `−12 × exp(−t / 0.6)` | −12, 0.6 h |
| Homeostatic | `−0.5 × t`, × 1.5 under building debt | −0.5, 1.5 |
| Circadian | `6 × cos(2π (t − 8) / 24)` | 6, 8 h, 24 h |
| Post-lunch dip | `−3 × cos(2π (t − 7.5) / 12)` | −3, 7.5 h, 12 h |
| Debt offset | `−5` under building debt | −5 |

The code says only the shape is cited and the sizes are "unverified for any one person" (`form-c.ts:76-78`).

**Blending with the owner's own shape.** The owner's measured shape takes a share of `min(1, days / 28)` once at least 7 matching days support it (`form-c.ts:20`, `:100`). The Form screen does not pass a personal shape today (`form-view.ts:57`), so the forecast is the prior alone `[inference from the call site]`.

**Other parameters.**

| Parameter | Value | Source |
|---|---|---|
| Step | 15 min, or longer so at most 96 points | `form-c.ts:105`; `form-view.ts:12`, `:56` |
| Bedtime | Median start of earlier nights; 23:00 local with none | `form-view.ts:13`, `:36-39`, `:54` |
| Wake | End of last night's sleep; 07:00 local with none | `form-view.ts:53` |
| Thinking window | Highest point of the shape between 1.5 h and 7 h awake, ± 1 h (± 0.5 h under debt) | `form-c.ts:110-116` |
| Training window | Same, between 7 h and 13 h awake | `form-c.ts:116` |
| Trough | Lowest forecast point between the two windows, ± 30 min | `form-view.ts:62-67` |

The Form screen sends both windows as `peak` and the trough as `trough` (`form-view.ts:61-68`).

**The stored curve (`form-curve.v1`).** A separate path: Form re-run each quarter hour since waking, then projected from the owner's stored curves on at least 7 earlier days whose wake was within 120 min (`form-curve.ts:9-55`, `:62-66`). It is off in every environment (`wrangler.jsonc:158`, `:407`) and limited to the calendar day view (brain ADR-0081, main, lines 447-453).

### 3.6 The confidence word

- **`form.v11`:** `low` when nothing measured (tap only); `high` when Recovery parts and daytime strain are both present; `medium` otherwise (`form-c.ts:68`). No reasons are attached. Since `c6c7c8c9`, this word is `confidenceBand(formCoverage)`, with reasons derived from the stored pillar (section 7.3).
- **Stored row:** the row's `confidence` is Recovery's coverage × source confidence (`producer.ts:513`, `:416-420`). The model's Form band reads that row confidence: `high` from 0.66, `medium` from 0.33, else `low` (`packages/runtime/src/channels/health-context.ts:473-475`). So the model's "Form confidence" is Recovery's.
- **Source confidence:** apple 1, oura 0.85, whoop 0.8, health_connect 0.6, samsung 0.6 (`producer.ts:398`).

### 3.7 Missing data

**`form.v11` ladder** (`form-c.ts:49-73`):

| Has | Result |
|---|---|
| Measured parts within 6 h, with or without a tap | Available; basis `measured` or `measured_and_told` |
| Only a tap (no measured part, or data over 6 h old) | Available; basis `from_what_you_told_me`; confidence `low` |
| Nothing, data under 6 h old | Unavailable, `no_inputs` |
| Nothing, data over 6 h old | Unavailable, `stale_inputs` |

The research doc's fuller ladder (L0-L4: full wearable, sleep without HRV, phone only, tap only, nothing) is at research doc lines 563-579. L1 and L2 are not distinct in code: the code has no "sleep from phone wake and last use" estimate `[inference: no such signal in the read list, form-route.ts:20]`.

**`form.v10`:** unavailable with Recovery's reason when Recovery fails (`form.ts:84`); `stale_inputs` after 6 h (`form.ts:15`, `:87`); `baseline_immature` without one daytime part (`form.ts:169`).

**Partial health, no wearable, the one-tap check-in.**
- Partial health reaches the model as a words-only partial view behind `HEALTH_PARTIAL_CONTEXT` (`docs/proposals/ADR_0081_AMENDMENT_HEALTH_INVENTORY_2026-11-16.md:120-131`).
- Declining health "keeps the one-tap check-in and never blocks the owner" (`docs/app/HEALTH_PLANE_AMENDMENT.md:40`).
- No check-in or tap feeds Form today. The inbox fact `health_landed` has a `check_in` source, but it carries signal names only, no value (`packages/contracts/src/inbox/facts.ts:65-70`). The app's check-in is yes/no questions on a contract the backend does not serve (section 4).

### 3.8 Synthetic worked example (`form.v11`)

All values are synthetic, chosen to show the arithmetic.

- Recovery parts: sleep 70, HRV 60, resting HR 50. Recovery level = 60.
- Daytime: strain HR z = −0.5 → 60, HRV z = +0.5 → 60, strain = 60. Daylight z = +1 → 70. Movement z = +1 → `min(50, 70)` = 50. Tap 4 → 75.
- Daytime level = (60 + 70 + 50 + 75) / 4 = 63.75.
- Form = round((60 + 63.75) / 2) = 62, zone `steady`, basis `measured_and_told`, confidence `high`.
- Same day with debt building: tap share 0.5, daytime = (60 + 70 + 50 + 37.5) / 3.5 = 62.1, Form = 61, note `feels_fine_carrying_debt`.
- Tap 2 alone: Form = 25, zone `depleted`, basis `from_what_you_told_me`, confidence `low`.

### 3.9 Version identifiers

| Version | Meaning | Where |
|---|---|---|
| `form.safte-fast.v1` | ADR-0081 base algorithm (0.5/0.35/0.075/0.075). Now the device-fallback name only. Also the legacy name for rows with no version | Brain ADR-0081 main lines 42-50, 297; `packages/runtime/src/channels/health-context.ts:118` |
| `form.candidate.v1` … `v8` | Candidate lineage; `v8` is served when the provisional flag is off | `recovery.ts:6-15` |
| `form.v9` | Accepted in ADR-0081, 27 Oct (v8 on `recovery.v5`, shrinkage baselines) | Brain ADR-0081 main line 289 |
| `form.v10` | v9 plus steps standing in for movement. Served on staging | `recovery.ts:14`, `:18`; `supabase/migrations/20261116090000_health_context_steps.sql:1-2` |
| `form.v11` | Design C. Draft. Served live by `/app/v1/form` on staging | `form-c.ts:17` |
| `form-curve.v1` | The curve projection | `form-curve.ts:62` |
| `energy-windows.v1` | Resting-HR energy windows (separate method) | `energy-windows.ts:9` |

Rule: "Any change to an input, prior or constant is a new version, and old rows are never reinterpreted." (brain ADR-0081 main line 312)

---

## 4. Devices and sources

Priority in code: one source per day, preferring a source that holds that night's sleep, then rank `apple, oura, whoop, health_connect, samsung` (`producer.ts:115-118`, `:603-609`). ADR-0081's rule is per component: "Per-component highest confidence wins; Apple > Oura > WHOOP > Samsung is the equal-confidence/default tiebreaker. Baselines remain per source." (brain main line 57)

HRV method: RMSSD is canonical, SDNN a labelled fallback with its own baseline, never blended (`docs/app/HEALTH_PLANE_AMENDMENT.md:49`; `recovery.ts:21-23`). SDNN has no population prior (brain ADR-0081 main line 261).

| Source | Signals it supplies to Form | HRV method | Confidence, priority | Known gaps |
|---|---|---|---|---|
| **HealthKit, iPhone without a Watch** (`apple`) | Sleep if a sleep app writes it, steps, maybe daylight. No movement minutes, so steps stand in (`form.ts:121-122`) | None from the phone itself `[inference]` | 1.00; rank 1 | No overnight heart signal means no Recovery. `form.v10` then has no Form (`form.ts:84`). `form.v11` can still score from the daytime parts |
| **HealthKit, Apple Watch** (`apple`) | Sleep, overnight HRV, resting HR, hourly HR and HRV, daylight, movement minutes, steps, active energy, workouts | Both. HealthKit's own HRV is SDNN ("HealthKit reports SDNN", app `modules/health/ios/HealthKitManager.swift:344-348`). From health revision 5 the phone also computes RMSSD from the Watch's beat-to-beat series and sends it as a separate sample (`HealthKitManager.swift:56`; app `src/health/normalize/fromRange.ts:119-122`). The backend uses RMSSD first, SDNN only without an RMSSD standing (`recovery.ts:23`) | 1.00; rank 1 | A night with no beat series falls back to SDNN, which has no prior and joins at 7 own nights (brain ADR-0081 main line 261). Open brain PR #59 would make every iOS overnight HRV a candidate until the app names its writer (via subagent; PR line 811) |
| **Health Connect, any writer** (`health_connect`) | Sleep, HRV if the writer gives one, resting HR, hourly HR, steps. No movement minutes (`form.ts:121`) | RMSSD or SDNN as written | 0.60; rank 4. Any writer accepted since 19 Nov (`docs/proposals/ADR_0081_AMENDMENT_HEALTH_CONNECT_ANY_WRITER_2026-11-19.md:17-18`; `producer.ts:406-407`) | The phone picks one writer per kind and slot, Samsung Health first (same amendment, line 9). Merged hourly totals name no writer (line 25). Manual entries scored like recorded ones (line 41) |
| **Samsung SDK** (`samsung`) | Same family as Health Connect | As written | 0.60; rank 5 | Galaxy Watch nights without a resting reading use `asleep_hours_low` (`recovery.ts:12-13`, `:24`) |
| **WHOOP** (`whoop`, cloud API) | Sleep, resting HR, overnight HRV, workouts (`packages/runtime/src/health/providers/whoop-map.ts:7-20`) | RMSSD (`hrv_rmssd_milli`) | 0.80; rank 3 | No hourly windows, so no daytime parts. A WHOOP-only day has no `form.v10` (`form.ts:169`); `form.v11` scores from Recovery alone at `medium` `[inference from code]` |
| **Oura** | None. "nothing connects to Oura, stores its data or accepts it as a source" (`packages/runtime/src/health/providers/oura-map.ts:4-6`) | `average_hrv` not mapped: method unknown (`oura-map.ts:10-12`) | Code ranks it 0.85, rank 2 (`producer.ts:118`, `:398`), but the row write refuses `oura` (`20261116130000_health_form_curve.sql:85`) | Oura's terms allow AI use only through its own connector, no caching (`HEALTH_PLANE_AMENDMENT.md:41`). Oura data copied into Apple Health arrives as `apple` (line 82) |
| **Garmin** | No direct source. Ingest rejects `garmin` (`packages/contracts/src/app/health-ingest.test.ts:239`) | Via Apple Health or Health Connect only `[inference]` | As the transport | Open brain PR #59 would make Garmin `candidate_unaccepted` (via subagent) |
| **Waldo watch app** (Wear OS, `com.heywaldo.app`) | One overnight RMSSD per night, `wear-overnight-rmssd.v1`, in the Health Connect batch (brain ADR-0081 main lines 765-794) | RMSSD | 0.60 (line 776) | Accepted in design 14 Nov; validation in §4 still owed (line 763). Open brain PR #67 adds daytime HR per hour, switch `HEALTH_WEAR_DAY_HR` `"0"` (via subagent) |
| **Check-in / feel tap** | Ruled as a Form input; `formC` accepts it (`form-c.ts:30`) | n/a | n/a | No contract, no store, no route. `feel: null` always (`form-route.ts:33`) |

Tie-breaking detail: two wearables' sleep for one night is never added (`producer.ts:603-604`). Within Health Connect a later app's hour replaces the first at ingest (`producer.ts:402-405`).

---

## 5. Weight beside Form

**What it is.** The day's demand against the owner's usual. Higher means heavier. It is a separate pillar and never enters Form (`form-c.ts:13`, `:119`; `REBUILD_RULINGS_2026-11-29.md:44`). Its name is an open ruling: the research flags that "Weight" also means body mass (research doc lines 444, 736).

**The daily Weight score, `weight.v5`** (on integration):
- Shares: calendar meeting minutes 0.35, open-task minutes 0.3, messages 0.15, physical load 0.2 (`weight.ts:8-11`).
- Tasks and messages are always null today: the producer writes `messageCount: null, openTaskMinutes: null` (`producer.ts:615`).
- Physical load is the day's active energy, else movement and workout minutes (`weight.ts:13-21`).
- Any one part with a baseline gives Weight (`weight.ts:26-29`).
- Zones: `light` ≤ 20, `moderate` ≤ 40, `heavy` ≤ 60, `peak` above (`zones.ts:8`).

**`weight.v6` and mail minutes.** Not on integration. It is on `origin/claude/rebuild-data-f60491` (commit `94cb75f05`; `git merge-base --is-ancestor` says it is not an ancestor of `15a75005`).
- The `messages` part reads `mailMinutes` instead of `messageCount`, same 0.15 share (that branch, `weight.ts:9`; `types.ts:38-39`).
- Mail minutes are the model's estimate of the work one mail asks, 0 to 240 per mail, set through the `weigh_mail` tool. The owner's own figure holds (`packages/runtime/src/inbox/mail-weight.ts:6-12`, `:86`).
- Rows kept 90 days (`mail-weight.ts:13`). Only per-day totals leave the module.
- The version moves through `PROVISIONAL_ALGORITHM.weight = 'weight.v6'` (that branch, `recovery.ts:18`), so it is behind `HEALTH_PROVISIONAL_SCORES`.
- The producer accepts an optional `readMailDemand` (that branch, `producer.ts:26`, `:616`), but nothing passes it. Mail minutes do not reach Weight even on that branch.

**Weight by the hour** (the series drawn beside Form):
- `weightByHour` sums busy calendar minutes per local hour (`form-c.ts:121-126`).
- The Form screen sends each hour as `min(100, planned minutes / 60 × 100)` (`form-view.ts:48`). This is the share of the hour booked, not a score against the owner's usual.
- No mail minutes, tasks or workouts enter it.
- Empty when the calendar cannot be read (`form-view.ts:17-18`, `:48`).

---

## 6. What the model and the owner see

### 6.1 The model

- **Form in words.** The model sees the stored row's Form zone word, trend, freshness, confidence band, missing components, baseline state, sleep debt in words, and energy-window clock times (`packages/runtime/src/context-composer/prompt.ts:214-225`).
- **No Form number.** No Form score reaches the prompt. `get_health` returns readings, not scores (`packages/runtime/src/tools/live/health.ts:221-223`).
- **Version.** The Form view carries the row's version (`form.v10` on staging) (`health-context.ts:450`, `:500`), but `renderHealth` never prints it (`prompt.ts:214-229`). The model is not told which Form version it reads, and never sees `form.v11` (C31).
- **Names.** The model is told "Load" for the demand pillar (`prompt.ts:220`); the owner sees "Weight" (C20).
- **Readings.** With model-use consent, the owner's own readings reach the turn through `get_health`, turn only, "never stored or logged" (`health.ts:16-17`, `:223`).
- **Not given today:** the Form curve, the `form.v11` windows, Weight by the hour, the tap.

### 6.2 The owner (app)

- The app pins **health revision 5** (`waldo-app src/agent/contractRevisions.ts:49`, spot-checked). The backend serves up to revision 15 (`packages/contracts/src/app/health-ingest.ts:256`).
- It reads Form from `/app/v1/health/scores`, `/scores/history` and `/calendar/day`. It does not call `/app/v1/form` (via subagent).
- It shows Form, Recovery and Weight as three rings (via subagent, `FormRings.tsx:13`), Form's parts as Circadian, Motion and Stress (`src/components/health/tiers.ts:44-47`, spot-checked), and the method name to the user ("This score uses method ${algorithm_version}", `scoresView.ts:161`, spot-checked).
- It never shows the confidence word (via subagent).
- The curve appears only on the calendar (via subagent, `DayGrid.tsx`).
- Explainer: "Form is Waldo's read of how ready you look for demanding work today." (`scoresView.ts:136`, spot-checked)

### 6.3 Fences that apply

- **Synced readings never go to memory, logs, R2, traces or third parties.** "never memory, R2, logs, traces, third parties or tainted paths" (brain PR #71, `0081-…authority.md:14`). Repo rule: `CLAUDE.md`, sensitive chat at ingress.
- **Model use needs consent.** Per source, `storage_compute` and `model_processing`, checked on every read (`HEALTH_PLANE_AMENDMENT.md:73`).
- **Inbox facts carry no values.** "Signal names and the local day only: no value, no free text" (`packages/contracts/src/inbox/facts.ts:65`).
- **Owner-stated readings** may be kept in memory as dated statements; synced readings never (`HEALTH_PLANE_AMENDMENT.md:61-66`).
- **Third-party sends and drafts** carry no health values unless the owner asks to share a specific item (`HEALTH_PLANE_AMENDMENT.md:18`).
- **Staging traces** may capture model text for opted-in testers; production never (`HEALTH_PLANE_AMENDMENT.md:21`).
- **Provider egress:** no signed DPA or zero-retention arrangement is recorded for scores and Form; "Owner to confirm" (`HEALTH_PLANE_AMENDMENT.md:74`).

---

## 7. Conflicts today

### 7.1 Which source wins

1. **The 29 Nov rulings set direction** (`REBUILD_RULINGS_2026-11-29.md`). Later lines supersede earlier ones (line 152).
2. **Accepted ADR-0081 text and its accepted amendments bind the served seams** until the design C amendment is accepted. `form.v10` stays served until then (`ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md:3`).
3. **Code creates no authority.** A version in code that no ADR accepts is drift, not a decision.
4. **Released app.v1 contracts change only by a new revision or a deprecation, never by removal** (`CLAUDE.md`, "Released contracts keep their semantics").

### 7.2 The conflicts

Thirty-one numbered conflicts (C1-C31), plus two minor drifts below the table. "Fix" names what must change; it authorises nothing.

| # | Conflict | Sides | Winner | Fix |
|---|---|---|---|---|
| C1 | **Five Form definitions in play** | ADR-0011 and ADR-0081 base `form.safte-fast.v1` (brain main ADR-0011 line 9; ADR-0081 lines 42-50); `form.v9` accepted 27 Oct (ADR-0081 line 289); `form.v10` served on staging with no ADR (`recovery.ts:18`); `form.candidate.v8` served when the flag is off (`recovery.ts:15`); `form.v11` draft (`form-c.ts:17`) | Design C as direction; ADR-0081 text binds until accepted | Accept the design C amendment in brain ADR-0081, and record `form.v10` (steps) there or retire it |
| C2 | **Two Forms served at once on staging** | `/app/v1/form` computes `form.v11` live (`form-route.ts:36`); the stored row, the model and `/health/scores` carry `form.v10` | ADR-0081 §1: one computation authority (brain main lines 28-36) | One producer writes one version; the Form screen reads it. `form-route.ts:33-37`, `index.ts:69`, `recovery.ts:18` |
| C3 | **The Form screen drops version and activation** | `appFormViewV1Schema` has no `algorithm_version` or `activation` (`packages/contracts/src/app/screens.ts:16-25`); ADR-0081 requires a version on every result (line 54, 312). The draft says "No app contract shape changes in this step" (amendment line 37). `formForecast` returns `provisional` (`form-c.ts:116`), but the view has no field for it, so a prior-only forecast cannot be labelled provisional (research scenario 9, line 773) | ADR-0081 | Add `algorithm_version`, `activation`, `basis`, `notes` and a forecast `provisional` flag as optional fields (additive) to `screens.ts:16-25` |
| C4 | **The feel tap has no input path** | Ruled input (rulings line 44); `formC` takes it (`form-c.ts:30`); route hardcodes `feel: null` (`form-route.ts:33`); no contract or store; the app's check-in is yes/no on an unpinned contract with no backend route (via subagent, app `check-in.ts:21-24`) | Ruling | New app.v1 tap contract (1-5, asked before any score is shown, research doc line 578), store as an owner-stated reading, pass into `formCInputOf` |
| C5 | **Learned weights not built; their storage not authorised** | Ruling says weights are learned from taps; `form-c.ts:9` defers; amendment line 32 says persistence is in scope but unbuilt | Ruling, through the amendment | Calibration store and held-out fit, after C4 |
| C6 | **Parts still in contracts, code and app** | Ruling: no parts (rulings line 154; amendment line 9). `healthPartKeysV1.form` is released (`health-ingest.ts:470-476`); `form.ts:173-181` emits parts; `HEALTH_SCORE_PARTS` is `"1"` on staging (`wrangler.jsonc:402`); app shows Circadian, Motion, Stress (`tiers.ts:44-47`) | Ruling | Stop serving Form parts (deprecate the `form` key list at a new revision, do not remove); app drops the Form parts rows |
| C7 | **Four confidence definitions** | ADR-0081 base: `coverage × weighted_source_confidence × freshness_factor` (line 59); 27 Oct: `coverage × source_confidence`, 0.75 when stale (lines 309-310); model's Form band = Recovery's confidence at 0.66/0.33 (`producer.ts:513`; `health-context.ts:473-475`); `form.v11` rule (`form-c.ts:68`). None carries reasons; ruling requires reasons (rulings line 92). App never shows it | Ruling | One Form confidence with reasons, written on Form's own row field and read by both the model and the app |
| C8 | **Daylight and movement scored the wrong way in the served Form** | `form.v10` nearness (`form.ts:117`, `:120`, `:127`); ruling: "daylight in a good direction" (rulings line 44; amendment line 17) | Ruling | Ship `form.v11` (C1, C2) |
| C9 | **Movement can pull Form down** | Amendment: movement above usual "never lowers Form" (line 17). `movementScore` caps at 50 (`form-c.ts:47`); inside a mean whose other parts are above 50, its presence lowers the level. Synthetic: daytime 63.75 with movement, 68.3 without (section 3.8) | Ruling's intent `[inference]` | Treat movement at or above usual as absent, or as neutral to the group mean |
| C10 | **Sleep debt does not lower the forecast level** | Comment: "Debt lowers the whole curve" (`form-c.ts:85`); research doc line 527. The `−5` offset (`form-c.ts:86`) cancels in `level + shape(t) − shape(now)` (`form-c.ts:108`). Debt only steepens the slope and narrows windows | Ruling (SAFTE reservoir idea) | Apply debt to the level, or drop the constant and fix the comment |
| C11 | **No circadian or regularity part in `form.v11`** | `form.v10` reads sleep midpoint (`form.ts:113`); `form-c-day.ts` dropped it; the amendment's "Before acceptance" asks for circadian phase from the owner's sleep midpoint (line 60) and the research for a regularity index (line 518) | Amendment, before acceptance | Add the regularity or phase part, or state it as shape only |
| C12 | **The two-process prior and the tap went live without their gates** | ADR-0081 27 Oct §7 defers "HI-5's second part: the SAFTE-shaped alertness term, as a 4-week shadow" and "HI-10: the felt-rating label" (brain main lines 396, 399). `/app/v1/form` serves the prior on staging | ADR-0081 | Gate the route until the amendment is accepted, or have the amendment lift the shadow explicitly |
| C13 | **Two Recoveries in one response** | `/app/v1/form` returns `recovery` weighted 0.5/0.3/0.2 (`form-view.ts:45`) beside a `form.v11` Form that averages Recovery's parts equally (`form-c.ts:63`) | Amendment line 14 (equal inside Form) | Decide whether Recovery as a pillar keeps 0.5/0.3/0.2 (amendment line 36 says the pillar is unchanged) and say so on the view |
| C14 | **The served Form switches off with Recovery** | `form.v10` takes Recovery's reason (`form.ts:84`). Ansh's 16 Nov ruling: "Form no longer takes Recovery's reason" (`ADR_0081_AMENDMENT_HEALTH_INVENTORY_2026-11-16.md:300-302`). ADR-0081 base requires sleep and HRV, coverage ≥ 0.925 (line 55-56) | Later ruling (16 Nov, then design C ladder) | Ship `form.v11`; amend ADR-0081 §2 eligibility |
| C15 | **What the model may see of Form** | ADR-0081 base matrix: no numeric Form in general prompt context (line 87); curve amendment: "Not shown: the model context" (line 453); design C draft: "digits for any reading or score do not" (amendment line 31); HEALTH_PLANE ruling 2: readings and derived context may reach the model (line 7); PR #71: "readings, scores and Form may reach the owner's runs" (line 14) | The owner's later rulings (HEALTH_PLANE ruling 2, PR #71 banner) | Resolved by owner ruling of 1 December 2026 (HEALTH_PLANE_AMENDMENT, "the model sees the Form curve"): the model reads the curve with `query_health` view `form`, numbers included |
| C16 | **Health Connect writer rule** | Brain ADR-0081 main: Samsung Health only (line 306); backend accepted any writer 19 Nov (amendment lines 3, 17); code accepts any writer (`producer.ts:406-407`); open brain PRs #59 and #67 assume a writer check (via subagent) | Owner acceptance of 19 Nov, carried by PR #71's ADR-0011 banner | Merge the any-writer text into brain ADR-0081; rebase or close #59 |
| C17 | **Oura half in, half out** | Producer ranks Oura 2nd at 0.85 (`producer.ts:118`, `:398`); the row write refuses `oura` (`20261116130000_health_form_curve.sql:85`); the ingest contract has no `oura` (`health-ingest.ts:18-20`); the mapper is not connected (`oura-map.ts:4-6`) | Oura's terms (`HEALTH_PLANE_AMENDMENT.md:41`) | Remove `oura` from `SOURCE_RANK` and `SOURCE_CONFIDENCE`, or document it as unreachable |
| C18 | **Source selection** | ADR-0081: per-component highest confidence, baselines per source (line 57). Code: one source per day, sleep-holding source first (`producer.ts:603-609`). Form screen: a source per day, so baselines can span sources (`producer.ts:710-724`) `[inference]`. Harm: an owner whose night comes only from WHOOP gets WHOOP for the whole day, which drops the phone's daytime strain, daylight and steps, the very parts of design C's daytime state `[inference]` | ADR-0081 until amended | Amend ADR-0081 to the one-source-per-day rule (it avoids "Frankenstein" rows, ADR-0011 line 37), and make `daysFromSeries` hold one source's days |
| C19 | **Where Form is computed** | ADR-0081 §1: "never in the app, Durable Object, model, prompt, or provider adapter" (line 30). Code: producer in `OwnerDO` (`owner-do.ts:6284`) and the Worker (`app-api.ts:324`); Form screen in `OwnerDO` (`owner-do.ts:2205`). SQL only validates | ADR-0081 §1 binds until amended; needs an ADR decision | Amend §1 to name the Worker/DO producer writing only through the signed RPC, or move the computation |
| C20 | **Weight by the hour is not Weight** | Ruling: Weight is planned demand drawn beside Form (rulings line 44). `weight_by_hour` is the booked share of each hour (`form-view.ts:48`), not against the owner's usual; mail minutes and tasks never reach it. The pillar also has two names: the model is told "Load" (`prompt.ts:220`; `load_zone`, `missing_pillars.load` in `crs.ts:89`, `:189`) while the app and rulings say "Weight" | Ruling (open on details and on the name, research doc line 736) | Define Weight-by-hour in the amendment; decide whether it uses the owner's usual; one name in the model and the app after the naming ruling |
| C21 | **weight.v6 changes a released part key's meaning** | `messages` meant a message count; on the data branch it reads mail minutes (`weight.ts:9` there) under the same released key (`health-ingest.ts:475`) | Released contract rule | New part key (e.g. `mail`) at a new revision, or a documented meaning change in the contract |
| C22 | **Version names reused** | `HEALTH_BASELINE_HISTORY_2026-10-28.md:29` reserves `form.v10` and `weight.v6` for longer baselines; code uses `form.v10` for steps (`recovery.ts:14`) and the data branch uses `weight.v6` for mail minutes The proposal was never accepted, so it reserved nothing | Mark the proposal superseded and give its baselines new names |
| C23 | **Zone cut points and words** | 80/60/40, `energized/steady/flagging/depleted` (`zones.ts:6`; `crs.ts:26-31`; ADR-0081 lines 60, 293-296). ADR-0019 main: "Form > 75 = peak / Form 55-74 = neutral / Form < 55" (lines 18, 36, 47); superseded on PR #71 (line 11). Brain `01-Waldo/design/metric-explanations-ui.md:25`: ">80 = hard work day. <50 = protect energy." App fake data 75/55/35 (via subagent, `scoresPreview.ts:31`). Stored row words `low/moderate/good/high/unknown` (`HEALTH_PLANE_AMENDMENT.md:51`) | ADR-0081 (80/60/40, a convention per research doc line 613) | Merge PR #71; correct the brain UI doc; leave the row vocabulary behind the zone bridge |
| C24 | **Freshness** | Form: unavailable 6 h after the newest hour (`form.ts:15`; `form-c.ts:19`). ADR-0081 base: fresh ≤ 6 h compute and ≤ 36 h source, stale to 72 h (line 58). 27 Oct: compile age (line 310). Readings: 36/72 h (`crs.ts:94-99`) | 27 Oct amendment for rows; code for live Form | State one Form freshness rule in the amendment |
| C25 | **Baseline window** | 30 days (`stats.ts:4`; ADR-0081 line 252); long-history draft: "the owner's normal (28 days)" and the same week last year (`HEALTH_PLANE_AMENDMENT.md:35`); open brain PR #60 asks 30 or 60 (via subagent) | ADR-0081 (30 days) until amended | Owner ruling; then one constant |
| C26 | **Cycle adjustment** | ADR-0085 accepted in design: phase-adjusted baselines (brain main lines 73-79). Backend draft: "No score, driver, zone, load, Form or capacity input reads cycle data" (`docs/proposals/ADR_0081_AMENDMENT_CYCLE_TRACKING_2026-11-06.md:79`). Code: none | ADR-0085, which supersedes the draft (its line 167) | Mark the backend draft superseded; build behind the four owed checks |
| C27 | **CRS contract and ADR-0011 weights still live** | `CRS_FORM_WEIGHTS` 0.5/0.35/0.075/0.075 with a schema refine (`crs.ts:222-231`, `:253-262`); `crsPillarSchema` drives the model's `missing_components`, so daytime stress is never named (`crs.ts:34`, `:156`; `health-context.ts:205-214`); open brain PR #14 restates the weights as canon (via subagent) | PR #71: "CRS is deprecated now" | Deprecate `crs.ts` exports (no removal while released); give the Form view its own missing-input vocabulary; close or amend PR #14 |
| C28 | **What Form means in words** | Brain UI doc: "how sharp the brain is right now" (`metric-explanations-ui.md:25`); brain `01-Waldo/research/crs-updates.md`: "Cognitive Readiness Score"; app: "how ready you look for demanding work today" (`scoresView.ts:121`); research: "how much you have to give" (line 445) | Open owner ruling (research doc line 741) | Owner ruling, then one line in all three repos |
| C29 | **Three window methods** | `energy-windows.v1` from resting HR, served to the model and app (`energy-windows.ts:5-9`); `form.v11` thinking and training windows from the prior shape (`form-c.ts:110-116`); the `health-protocols` skill still cites Chauhan 2025 for "one or two windows of high mental capacity" (`packages/runtime/src/skills/bundled-text.ts:10`), which the citation check marks a mismatch (`FORM_CITATION_CHECK_2026-11-30.md:23`) | Amendment item 7 (windows are a planning aid) | One window method; correct the skill line |
| C30 | **The app is several revisions behind** | App pins health 5 and shows Recovery and Weight rings, Form parts, no confidence, curve on calendar only (section 6.2); rulings want a Form view with curve, windows, Weight beside it, and a version handshake (rulings lines 22-23) | Ruling | App lane: read `/app/v1/form`, show the confidence word, drop Form parts |
| C31 | **The model is not told the Form version** | ADR-0081 27 Oct §5: inside its destination row "the model receives … the algorithm version" (brain main lines 328-332). The view carries it (`health-context.ts:500`) but `renderHealth` never prints it (`prompt.ts:214-229`) | ADR-0081 | Print the version in the health paragraph, or amend §5 to drop it |

Two smaller drifts sit outside the table:
- The Form screen ignores the owner's stated sleep need (`form-route.ts:33`) while ADR-0081's 1 Nov amendment makes it a health-plane setting (brain main lines 641-667).
- `form-view.ts:53` assumes a 07:00 wake when last night has no sleep record. That is a fixed default, not the owner's.

### 7.3 Changes landed on `claude/rebuild-data-f60491` (lane A, 30 Nov)

Each row names the conflict, the commit and what is still owed. Switches named here are off by default in every environment.

| Conflict | Commit | What changed | Still owed |
|---|---|---|---|
| C9 | `f778be23`, `764b8357` | Movement above usual is left out of the daytime mean. With nothing else measured it puts the level at usual. Below usual it still lowers Form. A night plus phone steps now reads as the night. | None |
| C10 | `f778be23` | The −5 debt constant is gone from `priorShape`. Debt acts only as the steeper fall and the narrower windows. The level measured now already carries the short nights, so no hand-tuned debt weight is added to it. | Revisit if feel taps show the level should carry debt |
| C2, C3 | `c6c7c8c9` | With `HEALTH_FORM_V11=1` (beside `HEALTH_PROVISIONAL_SCORES=1`), the producer's row Form is `form.v11`, `candidate_unaccepted`, with no parts. It is written in the existing pillar keys, so no migration is needed. `/app/v1/form` shows that row's Form when given `readScores`. The form view gains optional `algorithm_version`, `activation`, `basis`, `notes`, `provisional` and `confidence_reasons`. | Owner-do wiring (shared notes). Switch-on waits on the app lane, because it removes Form parts (C6). |
| C7 | `c6c7c8c9` | One Form confidence. `form.v11` coverage (night and daytime heart both 1, one 0.6, other measured 0.4, told only 0.3) × source confidence is stored on the Form pillar. `confidenceBand` (0.66/0.33) turns it into the word for the model, the Form screen and `form.v11`. The model's Form band reads Form's pillar, not Recovery's. Reasons are derived from the pillar's used signals and baseline: `night_not_measured`, `daytime_heart_not_measured`, `only_what_you_told_me`, `baseline_still_forming`, `source_less_certain`. | `source_less_certain` cannot be read from a stored row, which keeps only the product |
| Weight, section 5 | `94cb75f05` (producer) | The producer accepts `readMailDemand` and feeds mail minutes into `weight.v6` | Owner-do passes `mailWeightBook(...).minutesByDay` (shared notes). C21, the reuse of the released `messages` key, is still open. |
| C4 | `37b740cf8`, `5612123d` and the tap-only commit after them | The 1–5 feel tap is kept on the health plane (`waldo.health_logs`, kind `feel`) under live storage consent, served by `POST /app/v1/form/feel`, and read by `form.v11` for today. An owner with no wearable grants the `app` source's consent (copy 5, health revision 16) through the one consent path. With no reading, the producer writes today's Form from the tap alone on the `app` basis, never accepted, at told-only confidence (0.3). The Form screen shows it instead of a 404, and the model's partial block names it as Form "only from what the owner told Waldo today". A stored tap asks one recompute. | Migrations 20261201030000 and 20261201040000 need the owner's go; the owner reviews the `app` consent and its copy; withdrawal does not yet delete taps (HEY-299); the phone sleep estimate (open question 14) |

The stored curve (`form-curve.v1`) returns no curve for a `form.v11` row, because its measured points re-run `form.v10`. The Form screen's forecast is unaffected.

### 7.4 The top three code changes

The test for choosing: which change makes the ruled definition true end to end.

1. **Serve one Form version from one authority.** The producer writes `form.v11` (as `candidate_unaccepted` until the amendment is accepted); `/app/v1/form`, the model and `/health/scores` all read that row. Add `algorithm_version`, `activation`, `basis` and `notes` to the Form view additively. Files: `packages/runtime/src/output/form-route.ts:33-37`, `packages/runtime/src/health/scores/index.ts:69`, `recovery.ts:18`, `packages/runtime/src/health/producer.ts:505-516`, `packages/contracts/src/app/screens.ts:16-25`. (C1, C2, C3, C8, C14)
2. **Build the tap input path.** A tap contract (1-5, asked before any score is shown), stored as an owner-stated reading on the health plane, passed into `formCInputOf` instead of `feel: null` (`form-route.ts:33`). This makes the tap-only rung and later calibration possible. (C4, C5)
3. **One confidence with reasons.** Write Form's own confidence on Form's row field, not Recovery's (`producer.ts:513`); read it for the model's band (`packages/runtime/src/channels/health-context.ts:473-475`) and for the app; add the reasons the ruling asks for (`form-c.ts:68`). (C7)

Fourth, after these: deprecate the CRS contract (C27).

---

## 8. Open research questions

1. **Do equal weights beat or lose to learned weights on held-out taps?** Falsifier toward design B: calibration never beats equal weights and the tap alone predicts as well as Form (research doc line 510). Dawes 1979 is the cited basis for equal start (line 491).
2. **Does planned demand predict how the owner feels beyond realised load and strain?** The "toward A" test needs afternoon taps on a randomised share of days (research doc lines 507-509; amendment line 72).
3. **Does the two-process prior beat the plain personal shape or a flat line after 4 weeks?** (research doc line 511). Prior amplitudes are unverified for any person (`form-c.ts:76-78`). Sources: Borbély 2016, Monk 2005, Hilditch & McHill 2019 (citation check verdicts in `FORM_CITATION_CHECK_2026-11-30.md`).
4. **How many taps does calibration need?** Synthetic arithmetic gives about 16 for an offset, more for weights; compliance decays 1-2% a week (research doc lines 664-672; Tonkin 2023).
5. **HRV baseline.** Rolling ln RMSSD with a ±0.5 SD band has no verified source for the band; the 2.4-3% smallest worthwhile change is not in the paper cited (`FORM_CITATION_CHECK_2026-11-30.md:28`; amendment line 59). Plews 2012/2013 and Buchheit 2014 support rolling, individual trends.
6. **Does the RMSSD prior fit whole-night averages?** The prior is from a 06:00-07:00 window (`baseline.ts:26-27`; ADR-0081 line 819).
7. **SDNN nights.** An Apple Watch night without a beat-to-beat series falls back to SDNN, which has no prior (ADR-0081 line 261; HI-3). How often does that happen, and does phone-computed RMSSD from beat series agree with a reference? No validation of the phone's RMSSD is recorded `[inference: none found]`.
8. **Circadian phase.** Use sleep-debt-corrected mid-sleep on free days (Roenneberg 2004/2007, not 2003) (`FORM_CITATION_CHECK_2026-11-30.md:30`).
9. **Regularity.** A multi-night regularity index instead of one-night midpoint (research doc line 518; Phillips 2017; Windred 2024, both verified).
10. **Realised load.** How much a done session lowers a given owner's Form, learned from effort ratings (amendment line 20; research doc line 528). No ACWR (Impellizzeri 2020, "partly" verified).
11. **Daytime resting HR confounds.** The citation for strain, illness, alcohol and heat raising resting HR (Bellenger 2016) is a mismatch; a source is still needed (`FORM_CITATION_CHECK_2026-11-30.md:24`).
12. **Disagreement policy.** Quer 2021 supports sensors added to symptoms, not the report outranking measurement (`FORM_CITATION_CHECK_2026-11-30.md:29`). The 5(c) table is an open owner ruling (research doc lines 680-695).
13. **Cycle phase.** Size of luteal shifts per person; the two-cycle minimum (ADR-0085 lines 20, 77).
14. **Without a wearable.** A sleep estimate from phone wake and last use is ruled (rulings line 93) but has no method or validation yet.
15. **Validation bar.** ADR-0011 asked for at least 10 users × 30 days of paired data before launch (brain main ADR-0011 line 31). Nothing in code tracks it.

---

## 9. Sources read, and what could not be read

### Read in full or in the cited parts

waldo-backend at `15a75005`:
- `packages/runtime/src/health/scores/`: `form.ts`, `form-c.ts`, `form-c-day.ts`, `form-view.ts`, `form-curve.ts`, `recovery.ts`, `weight.ts`, `index.ts`, `stats.ts`, `baseline.ts`, `zones.ts`; parts of `sleep-debt.ts`, `energy-windows.ts`.
- `packages/runtime/src/health/producer.ts` (source rank, confidence, row, day choice), `providers/oura-map.ts`, `providers/whoop-map.ts` (headers).
- `packages/runtime/src/output/form-route.ts`, `screen-routes.ts`, `owner-output.ts` (route hookup); `channels/health-context.ts`; `context-composer/prompt.ts`; `tools/live/health.ts` (description); `channels/owner-do.ts:2205`, `:6278-6286`; `channels/app-api.ts:324`; `packages/runtime/wrangler.jsonc` (flags); `skills/bundled-text.ts` (health-protocols).
- `packages/contracts/src/app/screens.ts`, `health/crs.ts`, `app/health-ingest.ts` (sources, revisions, parts), `inbox/facts.ts`.
- `supabase/migrations/20261116090000_health_context_steps.sql`, `20261116130000_health_form_curve.sql`, and the source lists in every `health_context_write` definition.
- Docs: `docs/proposals/ADR_0081_AMENDMENT_FORM_DESIGN_C_2026-11-29.md`, `ADR_0081_AMENDMENT_HEALTH_CONNECT_ANY_WRITER_2026-11-19.md`, `ADR_0081_AMENDMENT_HEALTH_INVENTORY_2026-11-16.md` (Form sections), `ADR_0081_AMENDMENT_CYCLE_TRACKING_2026-11-06.md` (head and line 79); grep of every other `ADR_0081_*` file for Form; `docs/app/HEALTH_PLANE_AMENDMENT.md`; `docs/planning/REBUILD_RULINGS_2026-11-29.md`; `docs/research/FORM_CITATION_CHECK_2026-11-30.md` (summary and part A); `docs/planning/ADR_AUDIT_2026-11-30.md` and `REBUILD_CHECKLIST_2026-11-29.md` (Form lines); `docs/proposals/HEALTH_BASELINE_HISTORY_2026-10-28.md` (lines 1-29 via grep); `docs/planning/PATH_SWITCHES_2026-11-30.md:88`.
- Research branch: `docs/research/FORM_TIERED_METRIC_RESEARCH_2026-11-28.md`, sections 0, 1, 4, 5, 6.
- Data branch `claude/rebuild-data-f60491`: diff of `weight.ts`, `types.ts`, `producer.ts`, `recovery.ts`; `inbox/mail-weight.ts`.

waldo-brain:
- `origin/main`: ADR-0011 (full), ADR-0081 (lines 1-130, 144-200, 230-470, 761-835), ADR-0085 (grep for Form, baselines, switch, checks), ADR-0019 (Form lines), ADR-0024 (zone lines), `01-Waldo/design/metric-explanations-ui.md` (Form lines), `01-Waldo/research/crs-updates.md` (head), `01-Waldo/planning/WALDO_V1_MASTER_PLAN.md:410`.
- `origin/adr/one-loop-rulings-20261130`: ADR-0011 banner (line 10), ADR-0081 banner (line 14), ADR-0019 banner (line 11).

### Via subagent (leads; spot-checked where marked)

- **Brain open PRs #71, #69, #67, #61, #60, #59, #55, #34, #14**, from `gh pr diff`. Line numbers for these PRs in this document come from the subagent and were not re-read, except PR #71's banners, which were read directly.
- **waldo-app `origin/main`**: read directly by grep for the HRV method: `modules/health/ios/HealthKitManager.swift`, `modules/health/android/.../HealthConnectManager.kt`, `src/health/normalize/fromRange.ts`. Spot-checked `src/agent/contractRevisions.ts:1-12`, `:49`; `src/components/health/scoresView.ts:119-137`, `:161`; `src/components/health/tiers.ts:40-56`. Not spot-checked: `FormRings.tsx`, `HealthScores.tsx`, `MetricDetail.tsx`, `DayGrid.tsx`, `calendarModel.ts`, `scoresPreview.ts`, `appRoutesClient.ts`, `contracts/proposed/check-in.ts`, the Swift widget and Watch files.

### Not read, or not checkable

- The rest of the 247 brain files matching "form score" or "crs" (only the ones above were read).
- `docs/research/FORM_CITATION_CHECK_2026-11-30.md` parts B to D in full (summary read).
- Linear issues (HEY-359 and others): Linear needs `/mcp` authorisation in this session.
- Live staging behaviour, deployed SHAs, and stored rows: not inspected.
- No tests, typecheck or verify wall were run.
