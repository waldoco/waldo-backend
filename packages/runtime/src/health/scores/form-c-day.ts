import { formC, type Feel, type FormCInput, type FormCResult } from './form-c';
import { dayTotal, formReading, history, stressReadingByMethod, throughMinute } from './form';
import { standing } from './baseline';
import { provisionalRecoveryBasis } from './recovery';
import { localDayWindow, wallMinute } from './time';
import type { DayRecord } from './types';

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
