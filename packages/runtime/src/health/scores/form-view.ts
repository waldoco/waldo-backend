import { formForecast, weightByHour } from './form-c';
import { formCInputOf, type FormDayInput } from './form-c-day';
import { confidenceBand, formC, FORM_C_ALGORITHM, formConfidenceReasons, type FormConfidenceReason, type FormCResult } from './form-c';
import { provisionalRecoveryBasis } from './recovery';
import { localDayWindow } from './time';
import type { DayRecord } from './types';

// The Form screen's day (app.v1 form view): Form now, its curve to bedtime, the peak and trough windows and Weight by the
// hour, from the owner's own days. Scores only: no reading leaves this module. Waldo's line on the day is the model's, so
// note stays null here.
const HOUR_MS = 3_600_000;
const MAX_POINTS = 96;
const DEFAULT_BED_MINUTE = 23 * 60;

export type FormViewInput = FormDayInput & Readonly<{
  now: number;
  // Busy spans today across the owner's calendars, for Weight; null when the calendar could not be read.
  busy: readonly Readonly<{ start: number; end: number }>[] | null;
  // When the readings behind this view last synced.
  syncedAt: number;
  // Today's stored row Form, when it is form.v11: the one Form the model and /health/scores read, so the screen shows it too.
  stored?: StoredForm | null;
}>;
export type StoredForm = Readonly<{ score: number; confidence: number | null; activation: 'candidate_unaccepted' | 'accepted';
  signals: readonly string[]; baselineState: string | null; sourceConfidence: number | null }>;
export type FormView = Readonly<{
  day: string; time_zone: string; form: number | null; recovery: number | null;
  curve: readonly Readonly<{ at: number; value: number }>[];
  weight_by_hour: readonly Readonly<{ at: number; value: number }>[];
  windows: readonly Readonly<{ kind: 'peak' | 'trough'; start: number; end: number }>[];
  note: null;
  age: Readonly<{ observed_at: number | null; synced_at: number; age_ms: number }>;
  confidence: 'high' | 'medium' | 'low' | null;
  confidence_reasons?: readonly FormConfidenceReason[];
  algorithm_version?: string; activation?: 'candidate_unaccepted' | 'accepted';
  basis?: Extract<FormCResult, { state: 'available' }>['basis']; notes?: Extract<FormCResult, { state: 'available' }>['notes'];
  provisional?: boolean;
}>;

const minuteOfDay = (at: number, zone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(at).map(part => [part.type, part.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
};
// The owner's usual bedtime: the median start of their earlier nights by local minute (after-midnight starts count late).
const usualBedMinute = (earlier: readonly DayRecord[]): number => {
  const starts = earlier.flatMap(day => day.sleep ? [minuteOfDay(Date.parse(day.sleep.startAt), day.timezone)] : []).map(minute => minute < 12 * 60 ? minute + 24 * 60 : minute).sort((a, b) => a - b);
  return starts.length ? starts[Math.floor(starts.length / 2)]! : DEFAULT_BED_MINUTE;
};

export const formView = (input: FormViewInput): FormView => {
  const { today } = input;
  const { start: dayStart } = localDayWindow(today.day, today.timezone);
  const recoveryBasis = provisionalRecoveryBasis(today, input.earlier, input.sleepNeedMinutes);
  const recovery = 'reason' in recoveryBasis ? null : Math.round(recoveryBasis.components.reduce((sum, part) => sum + part.score * part.weight, 0) / recoveryBasis.components.reduce((sum, part) => sum + part.weight, 0));
  const formInput = formCInputOf(input);
  const result = formC(formInput);
  const weight_by_hour = input.busy === null ? [] : weightByHour(input.busy, dayStart).map(hour => ({ at: dayStart + hour.hour * HOUR_MS, value: Math.min(100, Math.round(hour.plannedMinutes / 60 * 100)) }));
  const observed = formInput.dataAgeHours === null ? null : Math.round(Date.parse(input.asOf) - formInput.dataAgeHours * HOUR_MS);
  const age = { observed_at: observed, synced_at: input.syncedAt, age_ms: Math.max(0, input.now - (observed ?? input.syncedAt)) };
  const stored = input.stored ?? null;
  if (result.state !== 'available' && !stored) return { day: today.day, time_zone: today.timezone, form: null, recovery, curve: [], weight_by_hour, windows: [], note: null, age, confidence: null };
  // The stored row is the one Form: its score is the level the curve starts from, and its confidence is the word every reader
  // gives. Without it the screen computes the same method from the same days.
  const level = stored?.score ?? (result.state === 'available' ? result.score : 0);
  const about = {
    confidence: stored ? confidenceBand(stored.confidence) : result.state === 'available' ? result.confidence : null,
    ...(stored ? { confidence_reasons: formConfidenceReasons(stored) } : {}),
    algorithm_version: FORM_C_ALGORITHM, activation: stored?.activation ?? 'candidate_unaccepted' as const,
    ...(result.state === 'available' ? { basis: result.basis, notes: result.notes } : {}),
  };

  const wakeAt = today.sleep ? Date.parse(today.sleep.endAt) : dayStart + 7 * HOUR_MS;
  const bedAt = dayStart + usualBedMinute(input.earlier) * 60_000;
  const span = Math.max(0, bedAt - input.now);
  const stepMinutes = Math.max(15, Math.ceil(span / 60_000 / (MAX_POINTS - 1)));
  const forecast = bedAt > input.now ? formForecast({ level, now: input.now, wakeAt, bedAt, debtBuilding: input.debtBuilding, stepMinutes }) : null;
  const curve = (forecast?.points ?? [{ at: input.now, score: level }]).slice(0, MAX_POINTS).map(point => ({ at: point.at, value: point.score }));
  const windows: FormView['windows'][number][] = [];
  if (forecast) {
    windows.push({ kind: 'peak', start: forecast.thinking.from, end: forecast.thinking.to });
    // The trough is the curve's lowest stretch between the morning peak and the evening one (the post-lunch dip).
    const middle = forecast.points.filter(point => point.at > forecast.thinking.to && point.at < forecast.training.from);
    if (middle.length) {
      const low = middle.reduce((a, b) => (b.score < a.score ? b : a));
      windows.push({ kind: 'trough', start: low.at - HOUR_MS / 2, end: low.at + HOUR_MS / 2 });
    }
    windows.push({ kind: 'peak', start: forecast.training.from, end: forecast.training.to });
  }
  return { day: today.day, time_zone: today.timezone, form: level, recovery, curve, weight_by_hour, windows, note: null, age, ...about, ...(forecast ? { provisional: forecast.provisional } : {}) };
};
