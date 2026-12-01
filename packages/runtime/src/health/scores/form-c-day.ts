import { formC, FORM_C_ALGORITHM, type Feel, type FormCInput, type FormCResult } from './form-c';
import { dayTotal, formReading, history, stressReadingByMethod, throughMinute } from './form';
import { labelOf, standing } from './baseline';
import { provisionalRecoveryBasis } from './recovery';
import { localDayWindow, wallMinute } from './time';
import type { DayRecord, FormResult, UsedSignal } from './types';

// form.v11 read from the owner's own days. HRV is read on the ln scale against the same method's own days only, never mixing
// methods (rmssd first, sdnn only when the day has no rmssd baseline). Every standing is the owner's own, shrunk toward a
// population prior only where baseline.ts holds one. Synced readings are read here and never leave as numbers: the result is
// a score, a zone, a basis and notes.
const HOUR_MS = 3_600_000;

export type FormDayInput = Readonly<{
  today: DayRecord; earlier: readonly DayRecord[]; sleepNeedMinutes: number | null; asOf: string;
  feel: Feel | null; debtBuilding: boolean;
}>;

export const formCInputOf = (input: FormDayInput): FormCInput => {
  const { today, earlier } = input;
  const recovery = provisionalRecoveryBasis(today, earlier, input.sleepNeedMinutes);
  const recoveryParts = 'reason' in recovery ? [] : recovery.components.map(component => component.score);
  const reading = formReading(today, input.asOf, true);
  const dataAgeHours = reading === null ? null : (Date.parse(input.asOf) - reading.settled) / HOUR_MS;
  const { end } = localDayWindow(today.day, today.timezone);
  const cutoff = reading === null || reading.settled >= end ? null : wallMinute(reading.settled, today.timezone);
  const same = (day: DayRecord) => throughMinute(day, cutoff);
  const now = same(today);

  const stress = stressReadingByMethod(now);
  const stressHistory = history(earlier, day => stressReadingByMethod(same(day)));
  const heartRate = stress && standing(stress.heartRate, stressHistory.map(entry => entry.value.heartRate), null);
  let hrvZ: number | null = null;
  if (stress) for (const method of ['rmssd', 'sdnn'] as const) {
    const value = stress.hrv[method];
    const own = stressHistory.flatMap(entry => (entry.value.hrv[method] === null ? [] : [entry.value.hrv[method]!]));
    const at = value === null ? null : standing(value, own, null, 'ln');
    if (at) { hrvZ = at.z; break; }
  }
  const zOf = (pick: (bucket: DayRecord['hourly'][number]) => number | null) => {
    const value = dayTotal(now, pick);
    const own = history(earlier, day => dayTotal(same(day), pick)).map(entry => entry.value);
    return value === null ? null : standing(value, own, null)?.z ?? null;
  };
  return {
    recoveryParts,
    strain: heartRate ? { heartRateZ: heartRate.z, hrvZ } : null,
    daylightZ: zOf(bucket => bucket.daylightMinutes),
    movementZ: zOf(bucket => bucket.movementMinutes) ?? zOf(bucket => bucket.steps ?? null),
    feel: input.feel, debtBuilding: input.debtBuilding, dataAgeHours,
    workoutDone: today.workouts.some(workout => Date.parse(workout.endAt) <= Date.parse(input.asOf)),
  };
};

export const formDay = (input: FormDayInput): FormCResult => formC(formCInputOf(input));

// form.v11 as the stored row's Form pillar (owner ruling 17: one Form, served from one row to the app, the model and the
// Form screen). Candidate until the ADR-0081 design C amendment is accepted. coverage is Form's own (formCoverage), which the
// row keeps times its source's confidence; used names the night's signals and the daytime parts it read, and the days.
export const servedForm = (input: FormDayInput): FormResult => {
  const read = formCInputOf(input);
  const result = formC(read);
  if (result.state === 'unavailable') return { state: 'unavailable', reason: result.reason === 'no_inputs' ? 'no_readings' : result.reason };
  const recovery = provisionalRecoveryBasis(input.today, input.earlier, input.sleepNeedMinutes);
  const night = 'reason' in recovery ? null : recovery;
  const measured = result.basis !== 'from_what_you_told_me';
  const daytime: UsedSignal[] = !measured ? [] : [
    ...(read.strain ? ['stress' as const] : []), ...(read.daylightZ !== null ? ['daylight' as const] : []),
    ...(read.movementZ === null ? [] : [input.today.hourly.some(bucket => bucket.movementMinutes !== null) ? 'movement' as const : 'steps' as const]),
  ];
  const signals = [...(measured && night ? night.signals : []), ...daytime];
  const days = new Set([...(measured && night ? night.days : []), ...(daytime.length ? [input.today.day, ...input.earlier.filter(day => day.hourly.length > 0).map(day => day.day)] : [])]);
  // Only what the owner said names no signal, so it carries no provenance or baseline label.
  return {
    state: 'available', score: result.score, zone: result.zone, algorithm_version: FORM_C_ALGORITHM, activation: 'candidate_unaccepted',
    coverage: result.coverage, hrv_method: night?.hrvMethod ?? null, used: { signals, days: [...days].sort() },
    ...(signals.length ? { baseline: labelOf(night?.own ?? [], night?.usedPrior === true) } : {}),
  };
};
