import {
  getHealthArgsSchema, readingFreshness, HEALTH_READ_MAX_HOURLY_DAYS, HEALTH_READ_MAX_SESSIONS, HEALTH_SIGNALS, healthWorkoutSessionParts, healthWorkoutSessionSchema, TOOL_PERMISSIONS, triggerTypeSchema,
  type GetHealthArgs, type GetHealthResult, type HealthReadingsResult, type HealthReadSignal, type HealthSignal, type ToolHandler,
} from '@waldo/contracts';
import type { z } from 'zod';
import { md5Hex } from '../../channels/md5';
import { parseSeries, untruncated, withoutWear, withoutWhoopEcho, type Reading, type SleepStages, type StageTotals } from '../../health/producer';
import { localIso } from '../../channels/reminders';
import { daysBetween, localDayWindow, shiftDay } from '../../health/scores/time';
import { baselineFor, BASELINE_READ_DAYS, type Baseline, type DailyRow } from '../../health/baselines';
import type { ToolDispatcherContext } from '../dispatcher';
import type { OwnerClock } from './get-context';
import { healthAggregateAnswerSchema, healthAggregateQuerySchema, type HealthAggregateAnswer, type HealthAggregateQuery } from '../../health/aggregate';

// The owner's own readings for the owner's own model context. One read path, the router-signed series read the
// scores producer already uses; consent for both purposes is checked on every call; the result lives in the turn that
// asked (turn_only_output), so no value reaches the tool ledger, memory, logs or storage.
type SignedCall = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;
type ConsentRefusal = 'consent_required' | 'consent_withdrawn' | 'not_linked' | 'read_failed';
type ConsentState = Readonly<{ kind: 'granted'; sources: ReadonlySet<string> }> | Readonly<{ kind: ConsentRefusal }>;
type SeriesRange = Readonly<{ from: string; to: string; signals: readonly string[] }>;

export type HealthReadBook = Readonly<{
  consent(): Promise<ConsentState>;
  series(range: SeriesRange): Promise<unknown>;
  // Per-day aggregates over long history (waldo.health_daily_read), for baselines.
  daily?(range: SeriesRange): Promise<unknown>;
  // Aggregates over any window of history (waldo.health_aggregate), for the query tool: buckets, trend and lagged comparison.
  aggregate?(query: HealthAggregateQuery): Promise<HealthAggregateAnswer | Readonly<{ error: 'invalid_request' | 'not_linked' | 'read_failed' }>>;
  // One local day's stored scores row (waldo.health_scores_read), whose form_curve is the day's Form curve.
  scores?(day: string): Promise<unknown>;
  // Each day's scores over the last 7, 30 or 90 local days, with parts (waldo.health_scores_history).
  history?(window: number): Promise<unknown>;
  // The newest scored day as the model's context reads it (waldo.health_context_read), the one read that carries training load.
  context?(): Promise<unknown>;
  // What exists: consent rows, kinds per live source, long-history progress and the owner's health settings.
  consentRows?(): Promise<unknown>;
  inventory?(from: string, to: string): Promise<unknown>;
  progress?(): Promise<unknown>;
  settings?(): Promise<unknown>;
}>;

const REQUIRED_PURPOSES = ['storage_compute', 'model_processing'] as const;
type ConsentRow = Readonly<{ source: string; purpose: string; status: string; epoch: number }>;
const consentRow = (raw: unknown): ConsentRow | null => {
  const row = raw as Partial<ConsentRow> | null;
  return row && typeof row === 'object' && typeof row.source === 'string' && typeof row.purpose === 'string' && typeof row.status === 'string' && typeof row.epoch === 'number' ? (row as ConsentRow) : null;
};

// Consent is kept per source and purpose, and a source's epoch counts only its own rows. A source is readable when its
// own newest row for each purpose is granted; the series is cut to those sources, so a withdrawal on one source never
// reads through another. The refusal names what the owner would recognise: a withdrawal anywhere beats "not asked yet".
const consentState = (raw: unknown): ConsentState => {
  if (raw && typeof raw === 'object' && (raw as { error?: unknown }).error === 'not_linked') return { kind: 'not_linked' };
  const rows = (raw as { consents?: unknown } | null)?.consents;
  if (!Array.isArray(rows)) return { kind: 'read_failed' };
  const bySource = new Map<string, Map<string, ConsentRow>>();
  for (const row of rows.map(consentRow)) {
    if (!row) continue;
    const purposes = bySource.get(row.source) ?? new Map<string, ConsentRow>();
    const newest = purposes.get(row.purpose);
    if (!newest || row.epoch > newest.epoch) purposes.set(row.purpose, row);
    bySource.set(row.source, purposes);
  }
  const sources = new Set<string>();
  let withdrawn = false;
  for (const [source, purposes] of bySource) {
    const statuses = REQUIRED_PURPOSES.map((purpose) => purposes.get(purpose)?.status);
    if (statuses.every((status) => status === 'granted')) sources.add(source);
    else if (statuses.includes('withdrawn')) withdrawn = true;
  }
  if (sources.size > 0) return { kind: 'granted', sources };
  return { kind: withdrawn ? 'consent_withdrawn' : 'consent_required' };
};

export const healthReadBook = (call: SignedCall | null, doName: string | null): HealthReadBook => ({
  async consent() {
    if (!call || !doName) return { kind: 'not_linked' };
    try {
      return consentState(await call('health_consent_list', `health.consent_list.${doName}.${md5Hex('{}')}`, { p_do_name: doName, p_payload: '{}' }));
    } catch {
      return { kind: 'read_failed' };
    }
  },
  async series(range) {
    if (!call || !doName) return null;
    // Each stored name goes once. Several read signals share one (sleep and its four stages all read sleep_duration), and the
    // plane refuses a list longer than its known signals before it removes repeats, so a caller asking for every signal would
    // otherwise be refused outright.
    const payload = JSON.stringify({ ...range, signals: [...new Set(range.signals)] });
    return call('health_series_read', `health.series_read.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload });
  },
  async aggregate(query) {
    if (!call || !doName) return { error: 'not_linked' };
    const parsed = healthAggregateQuerySchema.safeParse(query);
    if (!parsed.success) return { error: 'invalid_request' };
    const payload = JSON.stringify(parsed.data);
    let raw: unknown;
    try { raw = await call('health_aggregate', `health.aggregate.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload }); } catch { return { error: 'read_failed' }; }
    const error = (raw as { error?: unknown } | null)?.error;
    if (error === 'invalid_request' || error === 'not_linked') return { error };
    const answer = healthAggregateAnswerSchema.safeParse(raw);
    return answer.success ? answer.data : { error: 'read_failed' };
  },
  async scores(day) {
    if (!call || !doName) return null;
    const payload = JSON.stringify({ day });
    return call('health_scores_read', `health.scores_read.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload });
  },
  async history(window) {
    if (!call || !doName) return null;
    const payload = JSON.stringify({ days: window, parts: true });
    return call('health_scores_history', `health.scores_history.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload });
  },
  async context() {
    if (!call || !doName) return null;
    return call('health_context_read', `healthctx.read.${doName}`, { p_do_name: doName });
  },
  async consentRows() {
    if (!call || !doName) return { error: 'not_linked' };
    return call('health_consent_list', `health.consent_list.${doName}.${md5Hex('{}')}`, { p_do_name: doName, p_payload: '{}' });
  },
  async inventory(from, to) {
    if (!call || !doName) return { error: 'not_linked' };
    const payload = JSON.stringify({ from, to });
    return call('health_inventory_read', `health.inventory_read.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload });
  },
  // Before answering, the plane drops the upload-progress rows of a source whose storage consent was withdrawn: the same
  // owner-scoped cleanup the app's onboarding read runs, which enforces the withdrawal and changes nothing the owner sees.
  async progress() {
    if (!call || !doName) return { error: 'not_linked' };
    return call('health_history_progress', `health.history_progress.${doName}.${md5Hex('{}')}`, { p_do_name: doName, p_payload: '{}' });
  },
  async settings() {
    if (!call || !doName) return { error: 'not_linked' };
    return call('health_settings_read', `health.settings_read.${doName}.${md5Hex('{}')}`, { p_do_name: doName, p_payload: '{}' });
  },
  async daily(range) {
    if (!call || !doName) return null;
    const payload = JSON.stringify({ ...range, signals: [...new Set(range.signals)] });
    return call('health_daily_read', `health.daily_read.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload });
  },
});

type Available = Extract<HealthReadingsResult, { state: 'available' }>['signals'][number];
type Method = NonNullable<Available['method']>;
type Fold = 'newest' | 'sum' | 'mean' | 'max';
// stored: the plane's signal. asleep: only time asleep is read, never time in bed. methods: a signal read one method at a
// time, never blended. value: what the signal reads from the stored reading, when it is not the reading's own value.
type Spec = Readonly<{ stored: HealthSignal; unit: Available['unit']; fold: Fold; asleep?: true; awake?: true; methods?: readonly Method[]; value?: (reading: Reading) => number | null }>;
// A provider night has stage totals rather than intervals; its light, deep and REM minutes read the same. Its time awake is
// all its awake time in bed, not waking time inside the night, so sleep_awake never reads it.
const TOTAL_OF: Partial<Record<keyof SleepStages, keyof StageTotals>> = { light: 'light', deep: 'deep', rem: 'rem' };
const stage = (key: keyof SleepStages): Spec => ({ stored: 'sleep_duration', unit: 'minutes', fold: 'newest', asleep: true, value: reading => reading.stages?.[key] ?? (TOTAL_OF[key] ? reading.stageTotals?.[TOTAL_OF[key]!] ?? null : null) });
const totals = (key: keyof StageTotals, unit: Available['unit']): Spec => ({ stored: 'sleep_duration', unit, fold: 'newest', asleep: true, value: reading => reading.stageTotals?.[key] ?? null });
const part = (key: string) => (reading: Reading): number | null => { const value = reading.provider?.[key]; return typeof value === 'number' && Number.isFinite(value) ? value : null; };
export const SIGNALS: Record<HealthReadSignal, Spec> = {
  sleep: { stored: 'sleep_duration', unit: 'minutes', fold: 'newest', asleep: true },
  sleep_midpoint: { stored: 'sleep_midpoint', unit: 'minute_of_day', fold: 'newest' },
  hrv: { stored: 'overnight_hrv', unit: 'ms', fold: 'newest', methods: ['rmssd', 'sdnn'] },
  resting_hr: { stored: 'resting_heart_rate', unit: 'bpm', fold: 'newest' },
  heart_rate: { stored: 'heart_rate_window', unit: 'bpm', fold: 'mean' },
  movement: { stored: 'movement_duration', unit: 'minutes', fold: 'sum' },
  daylight: { stored: 'daylight_duration', unit: 'minutes', fold: 'sum' },
  workouts: { stored: 'workout', unit: 'minutes', fold: 'sum' },
  sleep_light: stage('light'), sleep_deep: stage('deep'), sleep_rem: stage('rem'), sleep_awake: stage('awake'),
  sleep_efficiency: { stored: 'sleep_efficiency', unit: 'ratio', fold: 'newest' },
  respiratory_rate: { stored: 'respiratory_rate', unit: 'breaths_per_minute', fold: 'mean' },
  spo2: { stored: 'spo2', unit: 'percent', fold: 'mean' },
  wrist_temperature: { stored: 'wrist_temperature', unit: 'celsius', fold: 'newest', methods: ['absolute', 'baseline_delta'] },
  walking_hr: { stored: 'walking_heart_rate_average', unit: 'bpm', fold: 'newest' },
  hr_recovery: { stored: 'heart_rate_recovery', unit: 'bpm', fold: 'mean' },
  vo2_max: { stored: 'vo2_max', unit: 'ml_per_kg_min', fold: 'newest' },
  steps: { stored: 'steps_window', unit: 'count', fold: 'sum' },
  active_energy: { stored: 'active_energy_window', unit: 'kcal', fold: 'sum' },
  mindful: { stored: 'mindful_duration', unit: 'minutes', fold: 'sum' },
  body_mass: { stored: 'body_mass', unit: 'kg', fold: 'newest' },
  body_fat: { stored: 'body_fat_percentage', unit: 'percent', fold: 'newest' },
  lean_body_mass: { stored: 'lean_body_mass', unit: 'kg', fold: 'newest' },
  stand_hours: { stored: 'stand_hour', unit: 'count', fold: 'sum' },
  food_energy: { stored: 'nutrition', unit: 'kcal', fold: 'sum' },
  protein: { stored: 'nutrition', unit: 'g', fold: 'sum', value: reading => reading.nutrition?.protein_g ?? null },
  carbs: { stored: 'nutrition', unit: 'g', fold: 'sum', value: reading => reading.nutrition?.carbohydrate_g ?? null },
  fat: { stored: 'nutrition', unit: 'g', fold: 'sum', value: reading => reading.nutrition?.fat_g ?? null },
  daytime_hrv: { stored: 'hrv_window', unit: 'ms', fold: 'mean', methods: ['rmssd', 'sdnn'], awake: true },
  heart_rate_peak: { stored: 'heart_rate_window', unit: 'bpm', fold: 'max', value: reading => reading.max ?? null },
  // Read hourly only, as each hour's bands (bins); the value a fold would take is the hour's seconds counted.
  // Health revision 22. Hourly totals fold as sums, hourly means as means, single readings take the newest of the day.
  flights_climbed: { stored: 'flights_climbed_window', unit: 'count', fold: 'sum' }, basal_energy: { stored: 'basal_energy_window', unit: 'kcal', fold: 'sum' },
  total_energy: { stored: 'total_energy_window', unit: 'kcal', fold: 'sum' }, move_time: { stored: 'move_time_window', unit: 'minutes', fold: 'sum' },
  stand_time: { stored: 'stand_time_window', unit: 'minutes', fold: 'sum' }, wheelchair_pushes: { stored: 'wheelchair_pushes_window', unit: 'count', fold: 'sum' },
  water: { stored: 'water_window', unit: 'millilitres', fold: 'sum' }, caffeine: { stored: 'caffeine_window', unit: 'milligrams', fold: 'sum' },
  fiber: { stored: 'fiber_window', unit: 'g', fold: 'sum' }, sugar: { stored: 'sugar_window', unit: 'g', fold: 'sum' }, sodium: { stored: 'sodium_window', unit: 'milligrams', fold: 'sum' },
  saturated_fat: { stored: 'saturated_fat_window', unit: 'g', fold: 'sum' }, cholesterol: { stored: 'cholesterol_window', unit: 'milligrams', fold: 'sum' },
  alcoholic_drinks: { stored: 'alcoholic_drinks_window', unit: 'count', fold: 'sum' },
  walking_speed: { stored: 'walking_speed_window', unit: 'metres_per_second', fold: 'mean' }, walking_step_length: { stored: 'walking_step_length_window', unit: 'centimetres', fold: 'mean' },
  walking_asymmetry: { stored: 'walking_asymmetry_window', unit: 'percent', fold: 'mean' }, walking_double_support: { stored: 'walking_double_support_window', unit: 'percent', fold: 'mean' },
  running_speed: { stored: 'running_speed_window', unit: 'metres_per_second', fold: 'mean' }, cycling_speed: { stored: 'cycling_speed_window', unit: 'metres_per_second', fold: 'mean' },
  speed: { stored: 'speed_window', unit: 'metres_per_second', fold: 'mean' }, steps_cadence: { stored: 'steps_cadence_window', unit: 'steps_per_minute', fold: 'mean' },
  cycling_cadence: { stored: 'cycling_cadence_window', unit: 'revolutions_per_minute', fold: 'mean' }, environmental_audio: { stored: 'environmental_audio_window', unit: 'decibels_a', fold: 'mean' },
  headphone_audio: { stored: 'headphone_audio_window', unit: 'decibels_a', fold: 'mean' }, physical_effort: { stored: 'physical_effort_window', unit: 'kilocalories_per_hour_kilogram', fold: 'mean' },
  height: { stored: 'height', unit: 'metres', fold: 'newest' }, body_mass_index: { stored: 'body_mass_index', unit: 'kilograms_per_square_metre', fold: 'newest' },
  waist: { stored: 'waist_circumference', unit: 'centimetres', fold: 'newest' }, bone_mass: { stored: 'bone_mass', unit: 'kg', fold: 'newest' },
  body_water: { stored: 'body_water_mass', unit: 'kg', fold: 'newest' }, basal_metabolic_rate: { stored: 'basal_metabolic_rate', unit: 'kilocalories_per_day', fold: 'newest' },
  body_temperature: { stored: 'body_temperature', unit: 'celsius', fold: 'newest' }, basal_body_temperature: { stored: 'basal_body_temperature', unit: 'celsius', fold: 'newest' },
  blood_glucose: { stored: 'blood_glucose', unit: 'millimoles_per_litre', fold: 'newest' }, afib_burden: { stored: 'atrial_fibrillation_burden', unit: 'percent', fold: 'newest' },
  six_minute_walk: { stored: 'six_minute_walk_distance', unit: 'metres', fold: 'newest' }, walking_steadiness: { stored: 'walking_steadiness', unit: 'percent', fold: 'newest' },
  stair_ascent_speed: { stored: 'stair_ascent_speed', unit: 'metres_per_second', fold: 'newest' }, stair_descent_speed: { stored: 'stair_descent_speed', unit: 'metres_per_second', fold: 'newest' },
  breathing_disturbances: { stored: 'breathing_disturbances', unit: 'count_per_hour', fold: 'newest' }, uv_exposure: { stored: 'uv_exposure', unit: 'uv_index', fold: 'newest' },
  // The structured kinds are read as records, each with its own keys; their fold is only the day's newest value.
  blood_pressure: { stored: 'blood_pressure', unit: 'millimetres_of_mercury', fold: 'newest' }, health_alerts: { stored: 'health_alert', unit: 'count', fold: 'sum' },
  ecg: { stored: 'ecg', unit: 'count', fold: 'sum' }, state_of_mind: { stored: 'state_of_mind', unit: 'valence', fold: 'newest' }, workout_routes: { stored: 'workout_route', unit: 'count', fold: 'sum' },
  heart_rate_bins: { stored: 'heart_rate_bins_window', unit: 'seconds', fold: 'sum', value: reading => (reading.bins ? reading.bins.outside.reduce((a, b) => a + b, 0) + reading.bins.inside.reduce((a, b) => a + b, 0) : null) },
  // Health revision 24. WHOOP's own scores, each read as WHOOP stated it; naps summed for a day, never the night.
  whoop_recovery: { stored: 'provider_recovery', unit: 'percent', fold: 'newest' },
  whoop_strain: { stored: 'provider_day_strain', unit: 'strain', fold: 'newest' },
  whoop_sleep_need: { stored: 'provider_sleep_need', unit: 'minutes', fold: 'newest' },
  whoop_sleep_debt: { stored: 'provider_sleep_need', unit: 'minutes', fold: 'newest', value: part('debt_minutes') },
  whoop_sleep_performance: { stored: 'provider_sleep_performance', unit: 'percent', fold: 'newest' },
  whoop_sleep_consistency: { stored: 'provider_sleep_consistency', unit: 'percent', fold: 'newest' },
  naps: { stored: 'nap', unit: 'minutes', fold: 'sum' },
  skin_temperature: { stored: 'skin_temperature', unit: 'celsius', fold: 'newest' },
  time_in_bed: totals('in_bed', 'minutes'),
  sleep_cycles: totals('sleep_cycles', 'count'),
  sleep_disturbances: totals('disturbances', 'count'),
  max_hr: { stored: 'max_heart_rate', unit: 'bpm', fold: 'newest' },
  whoop_sleep_baseline: { stored: 'provider_sleep_need', unit: 'minutes', fold: 'newest', value: part('baseline_minutes') },
  whoop_sleep_need_strain: { stored: 'provider_sleep_need', unit: 'minutes', fold: 'newest', value: part('strain_minutes') },
  whoop_sleep_need_naps: { stored: 'provider_sleep_need', unit: 'minutes', fold: 'newest', value: part('nap_minutes') },
  whoop_steps: { stored: 'provider_day_strain', unit: 'count', fold: 'newest', value: part('step_count') },
  whoop_energy: { stored: 'provider_day_strain', unit: 'kcal', fold: 'newest', value: part('energy_kcal') },
  whoop_day_avg_hr: { stored: 'provider_day_strain', unit: 'bpm', fold: 'newest', value: part('avg_hr_bpm') },
  whoop_day_max_hr: { stored: 'provider_day_strain', unit: 'bpm', fold: 'newest', value: part('max_hr_bpm') },
};
type Session = z.infer<typeof healthWorkoutSessionSchema>;
// One session as the tool shows it: each stored part kept only when it is the shape the result admits, and an average heart
// rate above the maximum keeps neither, since one of the two is wrong and nothing says which.
const sessionOf = (reading: Reading): Session | null => {
  const workout = reading.workout;
  if (!workout?.activity) return null;
  const strain = (workout.detail.strain as { value?: unknown } | undefined)?.value;
  const stored: Record<string, unknown> = { ...workout.detail, strain, zone_minutes: workout.zoneSeconds?.map(seconds => round1(seconds / 60)) };
  const parts = Object.fromEntries(Object.entries(healthWorkoutSessionParts).flatMap(([key, part]) => {
    const parsed = part.safeParse(stored[key]);
    return stored[key] !== undefined && parsed.success ? [[key, parsed.data]] : [];
  }));
  if (typeof parts.avg_hr_bpm === 'number' && typeof parts.max_hr_bpm === 'number' && parts.avg_hr_bpm > parts.max_hr_bpm) { delete parts.avg_hr_bpm; delete parts.max_hr_bpm; }
  const session = healthWorkoutSessionSchema.safeParse({ day: reading.day, activity: workout.activity, minutes: reading.value, ...parts });
  return session.success ? session.data : null;
};

const round1 = (value: number): number => Math.round(value * 10) / 10;
// A reading's instant is when it ended, so a night's sleep ages from waking, not from falling asleep.
const instantOf = (reading: Reading, timezone: string): number =>
  reading.endAt ? Date.parse(reading.endAt) : reading.startAt ? Date.parse(reading.startAt) : localDayWindow(reading.day, reading.timezone ?? timezone).end;
export const localDayOf = (now: Date, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};

type Group = Readonly<{ source: string; method: Method | null; fromWatch: boolean; readings: readonly Reading[] }>;
// Every span the owner was asleep, by any source given: the owner was asleep whichever device said so. A reading falls
// in one when its middle does, the rule the producer uses for a night's vitals.
const asleepSpans = (sources: readonly Readonly<{ readings: readonly Reading[] }>[]): (readonly [number, number])[] =>
  sources.flatMap((source) => source.readings.flatMap((reading) => reading.signal === 'sleep_duration' && (reading.method === null || reading.method === 'asleep_duration') && reading.startAt && reading.endAt
    ? [[Date.parse(reading.startAt), Date.parse(reading.endAt)] as const] : []));
const duringSleep = (reading: Reading, spans: readonly (readonly [number, number])[]): boolean => {
  if (!reading.startAt || !reading.endAt) return false;
  const middle = (Date.parse(reading.startAt) + Date.parse(reading.endAt)) / 2;
  return spans.some(([from, to]) => middle >= from && middle <= to);
};
// One source per signal, the one with the most readings; for a signal with methods one method as well, so they never blend.
// The readings from Waldo's own watch app are a group of their own inside their source: the phone holds the same hour from
// its own store under another id, so taking both would count an hour's steps twice. On a tie the phone's readings stand.
// For a signal summed over a day, a part of a reading (a food entry's protein) is given for that day only when every reading
// that day carries it, so a day's sum is never a partial one. A signal that takes one reading (a night's deep sleep) is
// unaffected by another reading that lacks the part.
export const chooseGroup = (signal: HealthReadSignal, sources: readonly Readonly<{ source: string; readings: readonly Reading[] }>[]): Group | null => {
  const spec = SIGNALS[signal];
  const asleep = spec.awake ? asleepSpans(sources) : [];
  const groups = new Map<string, { source: string; method: Method | null; fromWatch: boolean; readings: Reading[] }>();
  const partial = new Set<string>();
  for (const source of sources) {
    for (const reading of source.readings) {
      if (reading.signal !== spec.stored) continue;
      if (spec.asleep && reading.method !== null && reading.method !== 'asleep_duration') continue;
      if (spec.awake && duringSleep(reading, asleep)) continue;
      const method = spec.methods?.find(known => known === reading.method) ?? null;
      if (spec.methods && method === null) continue;
      const value = spec.value ? spec.value(reading) : reading.value;
      if (value === null) { if (spec.fold === 'sum') partial.add(`${source.source}\u0000${reading.day}`); continue; }
      const fromWatch = reading.waldoWear === true;
      const key = `${source.source}\u0000${method ?? ''}\u0000${fromWatch ? 'watch' : ''}`;
      const group = groups.get(key) ?? { source: source.source, method, fromWatch, readings: [] };
      group.readings.push({ ...reading, value });
      groups.set(key, group);
    }
  }
  const whole = [...groups.values()].map(group => ({ ...group, readings: group.readings.filter(reading => !partial.has(`${group.source}\u0000${reading.day}`)) })).filter(group => group.readings.length > 0);
  return whole.sort((a, b) => b.readings.length - a.readings.length || a.source.localeCompare(b.source) || (a.method ?? '').localeCompare(b.method ?? '') || Number(a.fromWatch) - Number(b.fromWatch))[0] ?? null;
};

export const foldDay = (fold: Fold, readings: readonly Reading[], timezone: string): number | null => {
  if (readings.length === 0) return null;
  if (fold === 'sum') return Math.round(readings.reduce((total, reading) => total + reading.value, 0));
  if (fold === 'mean') return round1(readings.reduce((total, reading) => total + reading.value, 0) / readings.length);
  if (fold === 'max') return Math.max(...readings.map((reading) => reading.value));
  return [...readings].sort((a, b) => instantOf(b, timezone) - instantOf(a, timezone))[0]!.value;
};

const methodOf = (signal: HealthReadSignal, group: Group): Method | null => (signal === 'sleep' ? 'asleep' : group.method);
// Heart rate's lowest and highest over a day or an hour: the lowest of its windows' lowest and the highest of their highest,
// each given only when every window carries it, so a range is never read from part of the day.
const rangeOf = (signal: HealthReadSignal, readings: readonly Reading[]): Readonly<{ min?: number; max?: number }> => {
  if (signal !== 'heart_rate' || readings.length === 0) return {};
  const lows = readings.map(reading => reading.min), highs = readings.map(reading => reading.max);
  return {
    ...(lows.every((low): low is number => typeof low === 'number') ? { min: round1(Math.min(...lows)) } : {}),
    ...(highs.every((high): high is number => typeof high === 'number') ? { max: round1(Math.max(...highs)) } : {}),
  };
};

// The read names an hourly or a nightly read takes: those whose stored kind carries a value each hour, or once a night.
const readsOfGrain = (grain: 'hour' | 'night'): HealthReadSignal[] => (Object.keys(SIGNALS) as HealthReadSignal[]).filter((signal) => HEALTH_SIGNALS[SIGNALS[signal].stored].grain === grain);
const GRAIN_OF = { hourly: 'hour', nightly: 'night' } as const;
// Each hour of a day's readings that carries a start, folded within the hour, oldest first.
const byHour = (signal: HealthReadSignal, readings: readonly Reading[], timezone: string) => {
  const hours = new Map<number, Reading[]>();
  for (const reading of readings) if (reading.startAt) { const at = Date.parse(reading.startAt); hours.set(at, [...(hours.get(at) ?? []), reading]); }
  return [...hours.entries()].sort(([a], [b]) => a - b).flatMap(([at, held]) => {
    const value = foldDay(SIGNALS[signal].fold, held, timezone);
    return value === null ? [] : [{ at: localIso(at, timezone), value, ...rangeOf(signal, held) }];
  });
};
// Each hour's heart-rate bands, oldest first; an hour sent twice keeps its newest.
const binsByHour = (readings: readonly Reading[], timezone: string) => {
  const hours = new Map<number, Reading>();
  for (const reading of readings) if (reading.startAt && reading.bins) { const at = Date.parse(reading.startAt); const held = hours.get(at); if (!held || instantOf(reading, timezone) >= instantOf(held, timezone)) hours.set(at, reading); }
  return [...hours.entries()].sort(([a], [b]) => a - b).map(([at, reading]) => ({ at: localIso(at, timezone), from_bpm: reading.bins!.fromBpm, outside_workouts: [...reading.bins!.outside], in_workouts: [...reading.bins!.inside] }));
};
// The structured kinds' records, oldest first: each with its day, local time, value and the kind's own keys.
const STRUCTURED_READS: ReadonlySet<HealthReadSignal> = new Set<HealthReadSignal>(['blood_pressure', 'health_alerts', 'ecg', 'state_of_mind', 'workout_routes']);
const recordsOf = (readings: readonly Reading[], timezone: string) => [...readings].sort((a, b) => (a.startAt ?? '').localeCompare(b.startAt ?? '') || a.day.localeCompare(b.day))
  .map(reading => ({ day: reading.day, at: reading.startAt ? localIso(Date.parse(reading.startAt), timezone) : null, value: reading.value, detail: { ...(reading.detail ?? {}) } }));
// A day's night: its newest reading with a start and an end, and when it began and ended.
const nightOf = (day: string, readings: readonly Reading[], timezone: string) => {
  const night = [...readings].filter((reading) => reading.startAt && reading.endAt).sort((a, b) => instantOf(b, timezone) - instantOf(a, timezone))[0];
  return night ? [{ day, from: localIso(Date.parse(night.startAt!), timezone), to: localIso(Date.parse(night.endAt!), timezone), value: night.value }] : [];
};

const allowlist = triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('get_health'));

// wearHrv and wearAllDay: the wear switches. Off, the night's RMSSD and the all-day readings from Waldo's own watch app are
// each left out here as in every score.
export const getHealthHandler = (book: HealthReadBook, clock: OwnerClock, options: Readonly<{ wearHrv?: boolean; wearAllDay?: boolean }> = {}): ToolHandler<GetHealthArgs, GetHealthResult, ToolDispatcherContext> => ({
  name: 'get_health',
  description:
    "The owner's own health data, read live. readings (default): signals over up to 31 days ending today, one source per signal, by day, summary, hourly or nightly; heart_rate carries its min and max; sleep is time asleep; HRV and wrist temperature carry their method; food is what the owner's food app logged, never a judgement. day: one day's Form, Recovery and Weight with parts, usual ranges, day load, sleep debt, drivers, today's energy windows and stress curve, and training load on the newest scored day. days: scores of the last 7, 30 or 90 days. status: what health data exists and how fresh, consent per source, upload progress and sleep need; no readings. For longer spans or the whole history, query_health.",
  schema: getHealthArgsSchema,
  trigger_allowlist: allowlist,
  autonomy_gated: false,
  turn_only_output: true,
  async handle(input) {
    const what = input.what ?? 'readings';
    const timezone = clock.timezone;
    const today = localDayOf(clock.now(), timezone);
    if (what === 'status') return result(await readStatus(book, today));
    if (what === 'day' && daysBetween(input.day!, today) < 0) return { ok: false, code: 'invalid_args', error: `day must not be after today (${today}) in the owner's time zone` };
    const args = { signals: input.signals ?? [], from: input.from ?? today, to: input.to ?? today, aggregation: input.aggregation ?? 'daily' };
    const signals = [...new Set(args.signals)];
    if (what === 'readings') {
      if (daysBetween(args.to, today) < 0) return { ok: false, code: 'invalid_args', error: `to must not be after today (${today}) in the owner's time zone` };
      if (args.aggregation !== 'hourly' && signals.some(signal => signal === 'heart_rate_bins')) return { ok: false, code: 'invalid_args', error: 'the bands are read hourly only: aggregation hourly' };
      if (args.aggregation === 'hourly' || args.aggregation === 'nightly') {
        const allowed = readsOfGrain(GRAIN_OF[args.aggregation]);
        const refused = signals.filter((signal) => !allowed.includes(signal));
        if (refused.length > 0) return { ok: false, code: 'invalid_args', error: `${args.aggregation} reads only ${allowed.join(', ')}; not ${refused.join(', ')}` };
        if (args.aggregation === 'hourly' && daysBetween(args.from, args.to) >= HEALTH_READ_MAX_HOURLY_DAYS) return { ok: false, code: 'invalid_args', error: `hourly reads at most ${HEALTH_READ_MAX_HOURLY_DAYS} days` };
      }
    }
    const consent = await book.consent();
    if (consent.kind !== 'granted') return unavailable(consent.kind);
    if (what === 'day' || what === 'days') {
      return what === 'day' ? readDay(book, input.day!, today) : readDays(book, input.window!);
    }
    let raw: unknown;
    try {
      raw = await book.series({ from: args.from, to: args.to, signals: [...new Set(signals.flatMap((signal) => SIGNALS[signal].awake ? [SIGNALS[signal].stored, 'sleep_duration' as const] : [SIGNALS[signal].stored]))] });
    } catch {
      return unavailable('read_failed');
    }
    if (raw && typeof raw === 'object' && (raw as { error?: unknown }).error === 'not_linked') return unavailable('not_linked');
    const parsed = parseSeries(raw);
    if (parsed.kind === 'no_consent') return unavailable('consent_required');
    if (parsed.kind === 'failed') return unavailable('read_failed');
    const read = withoutWear(parsed.series, { hrv: options.wearHrv === true, allDay: options.wearAllDay === true });
    // Consent first: a WHOOP source the model may not read must not take an allowed source's copy of WHOOP's data with it.
    const readable = untruncated(read, 'get_health_truncated');
    const sources = withoutWhoopEcho({ ...readable, sources: readable.sources.filter((source) => consent.sources.has(source.source)) }).sources;
    const days: string[] = [];
    for (let day = args.from; daysBetween(day, args.to) >= 0; day = shiftDay(day, 1)) days.push(day);
    let newest = Number.NEGATIVE_INFINITY;
    let valued = 0;
    const series: Extract<HealthReadingsResult, { state: 'available' }>['signals'] = [];
    for (const signal of signals) {
      const group = chooseGroup(signal, sources);
      if (!group) continue;
      const byDay = new Map<string, Reading[]>();
      for (const reading of group.readings) {
        if (daysBetween(args.from, reading.day) < 0 || daysBetween(reading.day, args.to) < 0) continue;
        byDay.set(reading.day, [...(byDay.get(reading.day) ?? []), reading]);
        newest = Math.max(newest, instantOf(reading, timezone));
      }
      const values = days.map((day) => ({ day, value: foldDay(SIGNALS[signal].fold, byDay.get(day) ?? [], timezone), ...rangeOf(signal, byDay.get(day) ?? []) }));
      const present = values.map((entry) => entry.value).filter((value): value is number => value !== null);
      valued += present.length;
      const newestRead = signal === 'whoop_recovery' ? [...byDay.values()].flat().sort((a, b) => instantOf(b, timezone) - instantOf(a, timezone))[0] : undefined;
      const calibrating = typeof newestRead?.provider?.calibrating === 'boolean' ? { calibrating: newestRead.provider.calibrating } : {};
      const base = { signal, unit: SIGNALS[signal].unit, source: group.source as Available['source'], method: methodOf(signal, group), ...(group.fromWatch ? { from_watch: true as const } : {}), ...calibrating };
      const held = (day: string) => byDay.get(day) ?? [];
      series.push(args.aggregation === 'summary'
        ? { ...base, summary: { mean: present.length ? round1(present.reduce((total, value) => total + value, 0) / present.length) : null, min: present.length ? Math.min(...present) : null, max: present.length ? Math.max(...present) : null, days_with_value: present.length } }
        : args.aggregation === 'hourly' && signal === 'heart_rate_bins' ? { ...base, bins: days.flatMap((day) => binsByHour(held(day), timezone)) }
        : args.aggregation === 'hourly' ? { ...base, hours: days.flatMap((day) => byHour(signal, held(day), timezone)) }
        : args.aggregation === 'nightly' ? { ...base, nights: days.flatMap((day) => nightOf(day, held(day), timezone)) }
        : STRUCTURED_READS.has(signal) && args.aggregation === 'daily' ? { ...base, days: values, records: recordsOf(group.readings.filter(reading => daysBetween(args.from, reading.day) >= 0 && daysBetween(reading.day, args.to) >= 0), timezone) }
        : { ...base, days: values });
    }
    if (valued === 0) return unavailable('no_readings');
    const workoutGroup = args.aggregation === 'daily' && signals.includes('workouts') ? chooseGroup('workouts', sources) : null;
    const sessions = workoutGroup?.readings
      .filter(reading => daysBetween(args.from, reading.day) >= 0 && daysBetween(reading.day, args.to) >= 0)
      .sort((a, b) => a.day.localeCompare(b.day) || (a.startAt ?? '').localeCompare(b.startAt ?? ''))
      .flatMap(reading => sessionOf(reading) ?? []).slice(-HEALTH_READ_MAX_SESSIONS);
    const age = clock.now().getTime() - newest;
    return result({
      state: 'available', timezone, from: args.from, to: args.to, read_at: parsed.series.readAt, signals: series,
      freshness: readingFreshness(age),
      coverage: Math.round((valued / (signals.length * days.length)) * 1000) / 1000,
      ...(sessions ? { sessions } : {}),
    });
  },
});

// What each unavailable reason means for the reply, so the model neither retries a refusal nor guesses a reading.
const UNAVAILABLE_NEXT: Readonly<Record<Extract<GetHealthResult, { state: 'unavailable' }>['reason'], string>> = {
  consent_required: 'The owner has not turned on health sharing with Waldo, so nothing was read. Answer without their readings and say so; if they want Waldo to see them, sharing is turned on in the Waldo app.',
  consent_withdrawn: 'The owner turned health sharing off, so nothing was read. Answer without their readings, and do not ask them to turn it back on unless they bring it up.',
  not_linked: 'No phone or wearable has sent health data to Waldo for this owner yet, so nothing was read. Answer without readings; they can share health from the Waldo app on their phone.',
  no_readings: 'Sharing is on, but none of these signals has a reading on these days. Try once with a wider range (up to 31 days ending today) or other signals; if there is still none, say the phone or wearable may not have synced, and never invent a value.',
  read_failed: 'The health store could not be read just now. Try the same read once more; if it fails again, tell the owner their readings could not be checked right now.',
};
const result = (data: GetHealthResult) => ({ ok: true as const, data, source_taint: null });
type UnavailableReason = Extract<GetHealthResult, { state: 'unavailable' }>['reason'];
const unavailable = (reason: UnavailableReason) => result({ state: 'unavailable', reason, next: UNAVAILABLE_NEXT[reason] });
const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);
// The plane's answer when it has no row: why, as get_health names it.
const planeRefusal = (raw: unknown): UnavailableReason => {
  const body = record(raw);
  if (body?.error === 'not_linked') return 'not_linked';
  const reason = body?.unavailable;
  return reason === 'consent_required' || reason === 'consent_withdrawn' || reason === 'no_readings' ? reason : 'read_failed';
};
const present = (row: Record<string, unknown>, key: string, as = key): Record<string, unknown> => (row[key] === undefined || row[key] === null ? {} : { [as]: row[key] });
const scoreOf = (value: unknown): Record<string, unknown> | null => record(value);

// One day's scores row, as stored. Training load lives on the newest scored day only (the model context read): any other day
// says so rather than show nothing as if it were none.
const readDay = async (book: HealthReadBook, day: string, today: string) => {
  if (!book.scores) return unavailable('read_failed');
  let raw: unknown;
  try { raw = await book.scores(day); } catch { return unavailable('read_failed'); }
  const row = record(record(raw)?.scores);
  if (!row || row.day !== day || typeof row.timezone !== 'string' || typeof row.compiled_at !== 'string') return unavailable(row ? 'no_readings' : planeRefusal(raw));
  let context: Record<string, unknown> | null = null;
  try { context = record(record(await book.context?.())?.context); } catch { context = null; }
  const trainingLoad = context?.day === day ? (record(context.training_load) ?? { state: 'unavailable' as const, reason: 'not_computed' as const }) : { state: 'unavailable' as const, reason: 'newest_day_only' as const };
  return result({
    state: 'available', what: 'day', day, timezone: row.timezone, compiled_at: row.compiled_at,
    ...present(row, 'freshness'), form: scoreOf(row.form), recovery: scoreOf(row.recovery), weight: scoreOf(row.weight),
    ...present(row, 'components', 'parts'), ...present(row, 'usual'), ...present(row, 'day_load'), ...present(row, 'sleep_debt'), ...present(row, 'drivers'),
    ...(day === today ? { ...present(row, 'windows', 'energy_windows'), ...present(row, 'stress_curve') } : {}),
    training_load: trainingLoad,
  } as GetHealthResult);
};

const readDays = async (book: HealthReadBook, window: number) => {
  if (!book.history) return unavailable('read_failed');
  let raw: unknown;
  try { raw = await book.history(window); } catch { return unavailable('read_failed'); }
  const history = record(record(raw)?.history);
  if (!history || typeof history.from !== 'string' || typeof history.to !== 'string' || !Array.isArray(history.days)) return unavailable(planeRefusal(raw));
  const days = history.days.flatMap((entry) => {
    const row = record(entry);
    return row && typeof row.day === 'string' ? [{ day: row.day, form: scoreOf(row.form), recovery: scoreOf(row.recovery), weight: scoreOf(row.weight), ...present(row, 'components', 'parts'), ...(row.backfilled === true ? { backfilled: true as const } : {}) }] : [];
  });
  return result({ state: 'available', what: 'days', from: history.from, to: history.to, days });
};

// What exists, never a reading: each part read on its own and named unavailable on its own when it fails.
const STATUS_INVENTORY_DAYS = 30;
const readStatus = async (book: HealthReadBook, today: string): Promise<GetHealthResult> => {
  const part = async <T>(read: (() => Promise<unknown>) | undefined, shape: (raw: Record<string, unknown>) => T | undefined) => {
    if (!read) return { state: 'unavailable' as const, reason: 'read_failed' as const };
    try {
      const raw = record(await read());
      if (raw?.error === 'not_linked') return { state: 'unavailable' as const, reason: 'not_linked' as const };
      const shaped = raw && !raw.error ? shape(raw) : undefined;
      return shaped === undefined ? { state: 'unavailable' as const, reason: 'read_failed' as const } : shaped;
    } catch { return { state: 'unavailable' as const, reason: 'read_failed' as const }; }
  };
  const [consent, inventory, longHistory, sleepNeed] = await Promise.all([
    part(book.consentRows, (raw) => {
      if (!Array.isArray(raw.consents)) return undefined;
      const newest = new Map<string, ConsentRow>();
      for (const row of raw.consents.map(consentRow)) if (row) { const key = `${row.source}\u0000${row.purpose}`; const held = newest.get(key); if (!held || row.epoch > held.epoch) newest.set(key, row); }
      return [...newest.values()].map(({ source, purpose, status }) => ({ source, purpose, status }));
    }),
    part(book.inventory && (() => book.inventory!(shiftDay(today, -STATUS_INVENTORY_DAYS), today)), (raw) => Array.isArray(raw.sources) ? raw.sources as never : undefined),
    part(book.progress, (raw) => Array.isArray(raw.kinds) ? {
      granted: raw.long_history === true, horizon: typeof raw.horizon === 'string' ? raw.horizon : null,
      uploads: raw.kinds.flatMap((kind) => { const k = record(kind); return k && typeof k.source === 'string' && typeof k.kind === 'string' ? [{ source: k.source, kind: k.kind, chunks: Number(k.chunks) || 0, samples: Number(k.samples) || 0 }] : []; }),
    } : undefined),
    part(book.settings, (raw) => 'sleep_need_minutes' in raw ? (typeof raw.sleep_need_minutes === 'number' ? raw.sleep_need_minutes : null) : undefined),
  ]);
  return { state: 'available', what: 'status', consent, inventory, long_history: longHistory, sleep_need_minutes: sleepNeed } as GetHealthResult;
};

// Baselines for up to eight signals as of today: the owner's normal over the 28 days before, today's robust deviation, and
// the same week last year. Consent is checked as for get_health and the result is turn-only. Not yet a registered tool:
// the catalogue wires it (as get_health's baseline reads or its own tool) when the loop moves over.
// The stored signals waldo.health_daily_read answers for: numeric day values (no workouts, nutrition or bins).
// sleep_midpoint is left out: a minute of day wraps at midnight, so its median needs a noon anchor first.
const BASELINE_STORED: ReadonlySet<string> = new Set(['sleep_duration','sleep_efficiency','overnight_hrv','resting_heart_rate','daylight_duration','movement_duration','heart_rate_window','hrv_window','spo2','respiratory_rate','steps_window','active_energy_window',
  'wrist_temperature','walking_heart_rate_average','vo2_max','heart_rate_recovery','mindful_duration','body_mass','body_fat_percentage','lean_body_mass','stand_hour']);
export type HealthBaselineRead = Readonly<{ state: 'available'; day: string; baselines: readonly Baseline[] }> | Readonly<{ state: 'unavailable'; reason: ConsentRefusal | 'unsupported' }>;
export const readHealthBaselines = async (book: HealthReadBook, clock: OwnerClock, signals: readonly HealthReadSignal[]): Promise<HealthBaselineRead> => {
  if (!book.daily) return { state: 'unavailable', reason: 'unsupported' };
  // A signal read through its own extractor (a sleep stage out of the night's record) is not the stored day value: left out.
  const wanted = [...new Set(signals)].filter(signal => BASELINE_STORED.has(SIGNALS[signal].stored) && !SIGNALS[signal].value).slice(0, 8);
  if (!wanted.length) return { state: 'unavailable', reason: 'unsupported' };
  const consent = await book.consent();
  if (consent.kind !== 'granted') return { state: 'unavailable', reason: consent.kind };
  const today = localDayOf(clock.now(), clock.timezone);
  let raw: unknown;
  try { raw = await book.daily({ from: shiftDay(today, -(BASELINE_READ_DAYS - 1)), to: today, signals: [...new Set(wanted.map(signal => SIGNALS[signal].stored))] }); } catch { return { state: 'unavailable', reason: 'read_failed' }; }
  const body = raw as { error?: unknown; access?: unknown; days?: unknown } | null;
  if (body?.error === 'not_linked') return { state: 'unavailable', reason: 'not_linked' };
  if (body?.access === 'consent_withdrawn' || body?.access === 'consent_required') return { state: 'unavailable', reason: body.access };
  if (!body || !Array.isArray(body.days)) return { state: 'unavailable', reason: 'read_failed' };
  const rows = (body.days as unknown[]).flatMap((entry): DailyRow[] => {
    const row = entry as Partial<DailyRow> | null;
    if (!row || typeof row.source !== 'string' || !consent.sources.has(row.source) || typeof row.signal !== 'string' || typeof row.day !== 'string' || typeof row.n !== 'number') return [];
    return [{ source: row.source, signal: row.signal, method: typeof row.method === 'string' ? row.method : null, day: row.day, n: row.n, mean: typeof row.mean === 'number' ? row.mean : null, sum: typeof row.sum === 'number' ? row.sum : null, newest: typeof row.newest === 'number' ? row.newest : null }];
  });
  return { state: 'available', day: today, baselines: wanted.map(signal => ({ ...baselineFor(rows, SIGNALS[signal].stored, SIGNALS[signal].fold as Exclude<Fold, 'max'>, today), signal })) };
};
