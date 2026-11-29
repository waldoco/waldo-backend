# ADR-0081 amendment (draft): Form design C, `form.v11`

Status: **draft, not accepted.** Before acceptance: verify the literature citations, read the current CRS and Form code to keep what holds, and fold in per-person fitting, ln rMSSD baseline with ±0.5 SD bands (never mixing HRV methods), circadian phase from the owner's own sleep midpoint (MCTQ), no ACWR, and skin temperature as a flag only. Owner ruled design C on 29 November 2026 (`docs/planning/REBUILD_RULINGS_2026-11-29.md`, Form). The other Form rulings in the research doc §6.2 remain open, and the literature citations still need a verification pass before acceptance.

Evidence base: `docs/research/FORM_TIERED_METRIC_RESEARCH_2026-11-28.md` (branch `claude/form-tiered-metric-research`).

## What changes

**One curve (owner ruling, 29 Nov).** Form is a single number and a single curve to bedtime. Body, mind and cognition signals all feed it. No part scores, part shares or part layers appear in the contract, the stored row or the view. The equal weighting below describes how inputs combine inside the engine, not parts anyone sees.


1. **A new algorithm version, `form.v11`, beside `form.v10`.** v10 stays the served Form until this amendment is accepted and the app reads v11. Code: `packages/runtime/src/health/scores/form-c.ts`. Deterministic, computed without a model, versioned (ADR-0081 §1 holds).
2. **Level now** (internal combination) is the equal-weighted mean of two input groups present: Recovery (the night) and the daytime state. Equal weights apply level by level (research §4.9):
   - within Recovery, its parts present weigh equally (replacing sleep 0.5 / HRV 0.3 / resting HR 0.2 inside Form);
   - within the daytime state, its parts present weigh equally: awake strain (resting HR and HRV against the same hours of earlier days), daylight, light activity, the feel tap.
   No weight is hand-tuned. Learned per-person weights are a later step (below).
3. **Directions fixed.** Daylight above usual raises Form (v10 scored it by nearness, so more daylight lowered it). Movement above usual never lowers Form and on its own never raises it; less than usual lowers it.
4. **The feel tap** (1–5) is a daytime part. While sleep debt is building over several nights its weight is halved and the result carries `feels_fine_carrying_debt` when the tap is high (Van Dongen 2003).
5. **Degradation ladder** (research §4.7). With only a tap, Form is available, basis `from_what_you_told_me`, confidence low. With nothing, or with no measured hour for over 6 h and no tap, Form is unavailable. Missing data never becomes invented readiness.
6. **Realised load.** A done workout does not lower v11 until the owner's own response is learned; the result carries `session_done_response_not_learned` so the model is told a session happened.
7. **Forecast and windows.** `forecast(t) = level_now + shape(t) − shape(now)`. The shape blends a group-level two-process prior anchored on today's wake (sleep inertia, a late-morning high, an afternoon dip, an evening fall; Borbély 2016, Monk 2005, Hilditch 2019) with the owner's measured `form-curve.v1` shape once at least 7 matching days support it. The prior's amplitudes are unverified for any one person; only the shape is cited. Thinking and training windows come from the shape alone, so a late wake moves them by the same amount; building debt narrows them. The forecast never reads the calendar.
8. **Weight by the hour** (planned demand) is a separate series drawn beside Form. It never enters Form; demand enters Form only as it happens.

## Destinations (needs the owner's ruling)

- The Form-curve amendment keeps the curve out of model context. Design C needs the model to see the forecast's shape in words and the window clock times. Clock times are already allowed; scores are not. Proposed: zone words, clock times and confidence bands reach model context; digits for any reading or score do not.
- Persisting learned per-person parameters (weights, offset, shape) is new health-pattern persistence and is part of this amendment's scope, not built yet. Calibration must fit each tap against a Form computed without that day's tap, and be judged on held-out taps only.

## Not changed

- Recovery and Weight as served pillars; CRS contract; zone cut points (80/60/40, convention).
- No app contract shape changes in this step.

## Scenario tests

`packages/runtime/test/form-c.test.ts` covers research §6.3 scenarios 1, 2, 3 (as strain), 4, 5 (tap weight and note), 7, 8, 9, 10, 11 and the level-by-level equal weighting. Scenarios 6, 12–16 need the served path and the model's behaviour, and come with wiring.

## Open owner rulings (research §6.2)

Weight / body-mass naming; the tap's wording and schedule (including a randomised afternoon tap on some days, without which the "toward A" falsifier cannot fire); energy windows; two windows; disagreement policy; CRS contract retirement.
