# ADR-0081 amendment (draft): Form design C, `form.v11`

Status: **draft, not in force.** It takes effect only when the owner accepts it; until then `form.v10` stays the served Form. Owner ruled design C on 29 November 2026 (`docs/planning/REBUILD_RULINGS_2026-11-29.md`, Form). The literature citations were checked against primary sources on 30 November 2026 (`docs/research/FORM_CITATION_CHECK_2026-11-30.md`; summary under "Citations" below). Still open before acceptance: the owner rulings at the end, and the fold-ins listed under "Before acceptance".

Evidence base: `docs/research/FORM_TIERED_METRIC_RESEARCH_2026-11-28.md` (branch `claude/form-tiered-metric-research`).

## What changes

**One curve (owner ruling, 29 Nov).** Form is a single number and a single curve to bedtime. Body, mind and cognition signals all feed it. No part scores, part shares or part layers appear in the contract, the stored row or the view. The equal weighting below describes how inputs combine inside the engine, not parts anyone sees.


1. **A new algorithm version, `form.v11`, beside `form.v10`.** v10 stays the served Form until this amendment is accepted and the app reads v11. Code: `packages/runtime/src/health/scores/form-c.ts`. Deterministic, computed without a model, versioned (ADR-0081 §1 holds).
2. **Level now** (internal combination) is the equal-weighted mean of two input groups present: Recovery (the night) and the daytime state. Equal weights apply level by level (research §4.9):
   - within Recovery, its parts present weigh equally (replacing sleep 0.5 / HRV 0.3 / resting HR 0.2 inside Form);
   - within the daytime state, its parts present weigh equally: awake strain (resting HR and HRV against the same hours of earlier days), daylight, light activity, the feel tap.
   No weight is hand-tuned. Learned per-person weights are a later step (below).
3. **Directions fixed.** Daylight above usual raises Form (v10 scored it by nearness, so more daylight lowered it). Movement above usual never lowers Form and on its own never raises it; less than usual lowers it.
4. **The feel tap** (1–5) is a daytime part. While sleep debt is building over several nights its weight is halved and the result carries `feels_fine_carrying_debt` when the tap is high. Basis: under 14 days of restriction to 6 h or less, subjective sleepiness rose only slightly after the first days while performance kept falling (Van Dongen et al. 2003, verified). The halving itself is a design choice, not a fitted value.
5. **Degradation ladder** (research §4.7). With only a tap, Form is available, basis `from_what_you_told_me`, confidence low. With nothing, or with no measured hour for over 6 h and no tap, Form is unavailable. Missing data never becomes invented readiness.
6. **Realised load.** A done workout does not lower v11 until the owner's own response is learned; the result carries `session_done_response_not_learned` so the model is told a session happened.
7. **Forecast and windows.** `forecast(t) = level_now + shape(t) − shape(now)`. The shape blends a group-level two-process prior anchored on today's wake with the owner's measured `form-curve.v1` shape once at least 7 matching days support it. What is cited is the shape only:
   - the two-process structure (Borbély et al. 2016, verified);
   - an afternoon dip in performance (Monk 2005, verified for time-of-day effects);
   - sleep inertia after waking: performance typically back within 30 min, full recovery at least an hour (Hilditch & McHill 2019, verified; the research doc's "15–60 min" is corrected).
   The prior's amplitudes are unverified for any one person.
   Thinking and training windows come from the shape alone, so a late wake moves them by the same amount; building debt narrows them. **No source shows that a person has fixed high-capacity windows**: the review cited for it (Chauhan et al. 2025) found no main effect of chronotype in over 80% of studies and a synchrony effect in about half of young-adult studies. So the windows are a planning aid derived from the person's own curve, and Waldo's words must not present them as an established peak. The forecast never reads the calendar.
8. **Weight by the hour** (planned demand) is a separate series drawn beside Form. It never enters Form; demand enters Form only as it happens.

## Destinations (needs the owner's ruling)

- The Form-curve amendment keeps the curve out of model context. Design C needs the model to see the forecast's shape in words and the window clock times. Clock times are already allowed; scores are not. Proposed: zone words, clock times and confidence bands reach model context; digits for any reading or score do not.
- Persisting learned per-person parameters (weights, offset, shape) is new health-pattern persistence and is part of this amendment's scope, not built yet. Calibration must fit each tap against a Form computed without that day's tap, and be judged on held-out taps only.

## Not changed

- Recovery and Weight as served pillars; CRS contract; zone cut points (80/60/40, convention).
- No app contract shape changes in this step.

## Citations (checked 30 November 2026)

Every source the research doc cites was looked up and read (mostly abstracts through Europe PMC; full text where open). The full tables are in `docs/research/FORM_CITATION_CHECK_2026-11-30.md`. What bears on this amendment:

| This amendment leans on | Verdict | Note |
|---|---|---|
| Two-process structure (Borbély 2016; Borbély 1982) | verified; 1982 record only | 1982 has no abstract; 2016's quote matches. |
| Afternoon dip (Monk 2005) | verified for time of day | Does not support a synchrony effect. |
| Sleep inertia (Hilditch & McHill 2019) | partly | Duration corrected in item 7. |
| People under restriction stop noticing (Van Dongen 2003) | partly | Finding confirmed; n and the "up to 2 nights" attribution corrected in the research doc. |
| High-capacity windows (Chauhan 2025) | **mismatch** | Item 7 no longer rests on it. Also correct the `health-protocols` skill. |
| No ACWR (Impellizzeri 2020) | partly | Substance confirmed; the quote is not verbatim. |
| ln rMSSD baseline, trend over single nights (Plews 2012/2013, Buchheit 2014, Manresa-Rocamora 2021) | verified / partly | The smallest-worthwhile-change figure (2.4–3%) has no verified source; see below. |
| Chronotype from mid-sleep on free days (MCTQ) | partly | The sleep-debt correction is Roenneberg 2004/2007, not 2003. |
| Resting HR rising with strain, illness, alcohol, heat (Bellenger 2016) | **mismatch** | No resting-HR outcome in that paper; the confounds stay a statement of what can move the signal, without a citation, until a source is found. |
| Self-report against wearables (Quer 2021) | partly | Sensors added to symptoms beat symptoms alone; it does not support the report outranking measurement. Relevant to the open disagreement ruling. |

## Before acceptance

Fold in, each with its source status stated:
- **ln rMSSD baseline with ±0.5 SD bands**, never mixing HRV methods. The 0.5 SD band is a convention: no source checked here gives it (the AIS guide could not be opened, and the 2.4–3% figure is not in the paper cited for it). Ship it as a stated convention, or find the source.
- **Circadian phase from the owner's own sleep midpoint** (MCTQ mid-sleep on free days, sleep-debt corrected per Roenneberg 2004/2007).
- **No ACWR** (Impellizzeri 2020).
- **Skin temperature as a flag only.** Not covered by the citation check; no source is claimed.
- **Per-person fitting** (below).
- Read the current CRS and Form code to keep what holds.

## Scenario tests

`packages/runtime/test/form-c.test.ts` covers research §6.3 scenarios 1, 2, 3 (as strain), 4, 5 (tap weight and note), 7, 8, 9, 10, 11 and the level-by-level equal weighting. Scenarios 6, 12–16 need the served path and the model's behaviour, and come with wiring.

## Open owner rulings (research §6.2)

Weight / body-mass naming; the tap's wording and schedule (including a randomised afternoon tap on some days, without which the "toward A" falsifier cannot fire); energy windows; two windows; disagreement policy; CRS contract retirement.
