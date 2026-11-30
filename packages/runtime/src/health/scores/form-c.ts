import { clampScore, higherIsBetter, lowerIsBetter, mean } from './stats';
import { formZone } from './zones';
import type { FormZone } from '../../../../contracts/src/health/crs';

// Form, design C (form.v11; docs/research/FORM_TIERED_METRIC_RESEARCH_2026-11-28.md, ruled 29 Nov). Deterministic and
// versioned beside form.v10, which stays as served until the ADR-0081 amendment is accepted.
//   Level now: the equal-weighted mean of the two body parts present, Recovery (the night) and the daytime state. Equal
//   weights apply level by level (research 4.9): within Recovery its parts present, within the daytime state its parts
//   present (strain, daylight, light activity, the feel tap). Nothing is hand-tuned; learned weights come later from taps.
//   Shape: a group-level two-process prior anchored on today's wake (sleep inertia, a late-morning high, an afternoon dip,
//   an evening fall), blended with the owner's own measured shape as matching days accrue. It is the curve's shape, never a
//   weighted part, and it never reads the calendar.
//   Weight by the hour (planned demand) is drawn beside Form and never enters it; demand enters Form only as it happens.
// Directions fixed from v10: daylight above usual raises Form; movement above usual never lowers it. A done workout lowers
// Form only once the owner's own response is learned; until then the model is told it happened.

export const FORM_C_ALGORITHM = 'form.v11';
const HOUR_MS = 3_600_000;
export const FRESH_HOURS = 6;
export const PERSONAL_SHAPE_DAYS = 7;

export type Feel = 1 | 2 | 3 | 4 | 5;
export type FormCInput = Readonly<{
  // Recovery's parts present, each already scored 0-100 against the owner's own baseline (recovery.ts).
  recoveryParts: readonly number[];
  // Awake, resting heart rate and HRV against the same hours of earlier days, as z-scores; null when not measured today.
  strain: Readonly<{ heartRateZ: number; hrvZ: number | null }> | null;
  daylightZ: number | null;
  movementZ: number | null;
  feel: Feel | null;
  // Several short nights in a row (sleep-debt.ts trend): the tap's pull is halved, because people under chronic restriction
  // stop noticing their decline (Van Dongen 2003).
  debtBuilding: boolean;
  // Hours since the newest measured hour; null with no measured hour today.
  dataAgeHours: number | null;
  workoutDone: boolean;
}>;

export type FormBasis = 'measured' | 'measured_and_told' | 'from_what_you_told_me';
export type FormCResult =
  | Readonly<{ state: 'available'; algorithm_version: typeof FORM_C_ALGORITHM; score: number; zone: FormZone; basis: FormBasis; confidence: ConfidenceWord; coverage: number;
      notes: readonly ('feels_fine_carrying_debt' | 'session_done_response_not_learned')[] }>
  | Readonly<{ state: 'unavailable'; algorithm_version: typeof FORM_C_ALGORITHM; reason: 'no_inputs' | 'stale_inputs' }>;

const feelScore = (feel: Feel) => (feel - 1) * 25;

// Form's one confidence (owner ruling: a word with reasons on every Form result). How much of Form was measured: the night and
// the daytime heart both, one of them, or only what the owner said. The row keeps it times its source's confidence, and every
// reader (the model, the app, the Form screen) turns that number into the word with confidenceBand, so all say the same.
export const formCoverage = (input: Pick<FormCInput, 'recoveryParts' | 'strain'>, measured: boolean): number =>
  !measured ? 0.3 : input.recoveryParts.length && input.strain ? 1 : input.recoveryParts.length || input.strain ? 0.6 : 0.4;
export type ConfidenceWord = 'high' | 'medium' | 'low';
export const confidenceBand = (confidence: number | null): ConfidenceWord => confidence === null ? 'low' : confidence >= 0.66 ? 'high' : confidence >= 0.33 ? 'medium' : 'low';
// Why Form is no surer, from what the stored pillar names: the signals it used, how settled its baseline is, its source.
export const FORM_CONFIDENCE_REASONS = ['night_not_measured', 'daytime_heart_not_measured', 'only_what_you_told_me', 'baseline_still_forming', 'source_less_certain'] as const;
export type FormConfidenceReason = (typeof FORM_CONFIDENCE_REASONS)[number];
const NIGHT_SIGNALS = ['sleep', 'hrv', 'resting_heart_rate'];
// sourceConfidence is null where the reader cannot tell the source (a stored row keeps the product only).
export const formConfidenceReasons = (pillar: Readonly<{ signals: readonly string[]; baselineState: string | null; sourceConfidence: number | null }>): FormConfidenceReason[] => {
  const night = pillar.signals.some(signal => NIGHT_SIGNALS.includes(signal)), day = pillar.signals.includes('stress');
  return [
    ...(!night && !day && pillar.signals.length === 0 ? ['only_what_you_told_me' as const] : []),
    ...(night ? [] : ['night_not_measured' as const]),
    ...(day ? [] : ['daytime_heart_not_measured' as const]),
    ...(pillar.baselineState === 'provisional' ? ['baseline_still_forming' as const] : []),
    ...(pillar.sourceConfidence !== null && pillar.sourceConfidence < 1 ? ['source_less_certain' as const] : []),
  ];
};

export const formC = (input: FormCInput): FormCResult => {
  const stale = input.dataAgeHours !== null && input.dataAgeHours > FRESH_HOURS;
  const measured = !stale && (input.recoveryParts.length > 0 || input.strain !== null || input.daylightZ !== null || input.movementZ !== null);
  if (!measured && input.feel === null) return { state: 'unavailable', algorithm_version: FORM_C_ALGORITHM, reason: stale ? 'stale_inputs' : 'no_inputs' };

  const daytime: { score: number; share: number }[] = [];
  const strainScore = input.strain && mean([lowerIsBetter(input.strain.heartRateZ), ...(input.strain.hrvZ === null ? [] : [higherIsBetter(input.strain.hrvZ)])]);
  if (measured && strainScore !== null) daytime.push({ score: strainScore, share: 1 });
  if (measured && input.daylightZ !== null) daytime.push({ score: higherIsBetter(input.daylightZ), share: 1 });
  if (input.feel !== null) daytime.push({ score: feelScore(input.feel), share: input.debtBuilding ? 0.5 : 1 });
  // Less movement than usual lowers Form. More never lowers it and on its own never raises it (research 4.5), so it is left
  // out of the mean, where a fixed 50 would drag a good day or a good night down; with nothing else measured, the level is usual.
  if (measured && input.movementZ !== null && (input.movementZ < 0 || (daytime.length === 0 && input.recoveryParts.length === 0))) daytime.push({ score: Math.min(50, higherIsBetter(input.movementZ)), share: 1 });
  const weighted = (parts: readonly { score: number; share: number }[]) => parts.reduce((sum, part) => sum + part.score * part.share, 0) / parts.reduce((sum, part) => sum + part.share, 0);

  const levels = [
    ...(measured && input.recoveryParts.length ? [mean(input.recoveryParts)] : []),
    ...(daytime.length ? [weighted(daytime)] : []),
  ];
  const score = Math.round(clampScore(mean(levels)));
  const basis: FormBasis = !measured ? 'from_what_you_told_me' : input.feel === null ? 'measured' : 'measured_and_told';
  const coverage = formCoverage(input, measured);
  const confidence = confidenceBand(coverage);
  const notes = [
    ...(input.debtBuilding && input.feel !== null && input.feel >= 4 ? ['feels_fine_carrying_debt' as const] : []),
    ...(input.workoutDone ? ['session_done_response_not_learned' as const] : []),
  ];
  return { state: 'available', algorithm_version: FORM_C_ALGORITHM, score, zone: formZone(score), basis, confidence, coverage, notes };
};

// The group-level shape of a waking day in score points, by hours since waking: alertness as the circadian process less
// the homeostatic one (Borbely 2016), with sleep inertia (Hilditch 2019) and the post-lunch dip (Monk 2005). The size of
// each term is unverified for any one person and is learned from taps and measured curves; only the shape is cited.
export const priorShape = (hoursAwake: number, debtBuilding: boolean): number => {
  const t = Math.max(0, hoursAwake);
  const inertia = -12 * Math.exp(-t / 0.6);
  const homeostatic = -0.5 * t;
  const circadian = 6 * Math.cos((2 * Math.PI * (t - 8)) / 24);
  const dip = -3 * Math.cos((2 * Math.PI * (t - 7.5)) / 12);
  // Debt steepens the fall and (formForecast) narrows the windows, as energy-windows.ts shortens peaks. It does not lower the
  // level: the forecast starts at the level measured now, which already carries the short nights, so a constant here cancels.
  return inertia + homeostatic * (debtBuilding ? 1.5 : 1) + circadian + dip;
};

export type ForecastPoint = Readonly<{ at: number; score: number }>;
export type FormForecast = Readonly<{ points: readonly ForecastPoint[]; provisional: boolean;
  thinking: Readonly<{ from: number; to: number }>; training: Readonly<{ from: number; to: number }> }>;

// The curve from now to bedtime: the level now plus the shape's change since now. personalShape is the owner's own measured
// change by hours awake (form-curve.v1) with the matching days that support it; it takes over as those days accrue.
export const formForecast = (input: Readonly<{
  level: number; now: number; wakeAt: number; bedAt: number; debtBuilding: boolean;
  personalShape?: Readonly<{ at: (hoursAwake: number) => number; days: number }>;
  stepMinutes?: number;
}>): FormForecast => {
  const share = input.personalShape && input.personalShape.days >= PERSONAL_SHAPE_DAYS ? Math.min(1, input.personalShape.days / 28) : 0;
  const shape = (at: number) => {
    const hours = (at - input.wakeAt) / HOUR_MS;
    return (1 - share) * priorShape(hours, input.debtBuilding) + (share ? share * input.personalShape!.at(hours) : 0);
  };
  const step = (input.stepMinutes ?? 15) * 60_000;
  const base = shape(input.now);
  const points: ForecastPoint[] = [];
  for (let at = input.now; at <= input.bedAt; at += step) points.push({ at, score: Math.round(clampScore(input.level + shape(at) - base)) });
  // The windows come from the shape alone, so a late wake moves them by the same amount; debt narrows them.
  const peak = (from: number, to: number) => {
    let best = input.wakeAt + from * HOUR_MS;
    for (let at = best; at <= input.wakeAt + to * HOUR_MS; at += step) if (shape(at) > shape(best)) best = at;
    const half = (input.debtBuilding ? 0.5 : 1) * HOUR_MS;
    return { from: best - half, to: best + half };
  };
  return { points, provisional: share === 0, thinking: peak(1.5, 7), training: peak(7, 13) };
};

// What the day still asks, by the hour: planned minutes per local hour, drawn beside Form. It never enters Form.
export type WeightHour = Readonly<{ hour: number; plannedMinutes: number }>;
export const weightByHour = (busy: readonly Readonly<{ start: number; end: number }>[], dayStart: number): readonly WeightHour[] =>
  Array.from({ length: 24 }, (_, hour) => {
    const from = dayStart + hour * HOUR_MS, to = from + HOUR_MS;
    const minutes = busy.reduce((sum, span) => sum + Math.max(0, Math.min(to, span.end) - Math.max(from, span.start)), 0) / 60_000;
    return { hour, plannedMinutes: Math.round(minutes) };
  });
