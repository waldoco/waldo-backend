import { z } from 'zod';
import { appSyncTopicV1Schema } from '../../app/sync';
import { HEALTH_READS_WITHOUT_BASELINE, healthReadSignalSchema } from './reads';

// Deep reads over what already arrived: the inbox (every fact Waldo was told, in arrival order) and the owner's health
// baselines. Each pages rather than truncating.
export const whatsNewSinceArgsSchema = z.strictObject({
  cursor: z.int().min(0).default(0).describe('The seq to read after; 0 reads from the start. Pass the next value a page returned.'),
  kinds: z.array(z.enum(['mail', 'calendar', 'health_landed', 'device', 'app_open', 'contact', 'location', 'weather', 'onboarding', 'timer'])).min(1).max(10).optional(),
  limit: z.int().min(1).max(100).default(50),
});
export type WhatsNewSinceArgs = z.infer<typeof whatsNewSinceArgsSchema>;

// told_today: the owner's told-today record for today, whole, a page at a time.
export const toldTodayArgsSchema = z.strictObject({
  cursor: z.int().min(0).optional().describe('next_cursor from the previous page; omit for the first page.'),
});
export type ToldTodayArgs = z.infer<typeof toldTodayArgsSchema>;

export const personViewArgsSchema = z.strictObject({
  emails: z.array(z.email().max(320)).max(10).default([]),
  name: z.string().trim().min(2).max(200).optional(),
  // A People-map person id (the ref read_memory shows for a person).
  person: z.int().positive().optional(),
  max: z.int().min(1).max(50).default(20),
}).refine(args => args.emails.length > 0 || args.name !== undefined || args.person !== undefined, { error: 'give a People-map person, an email or a name', path: ['emails'] });
export type PersonViewArgs = z.infer<typeof personViewArgsSchema>;

export const deviceDayArgsSchema = z.strictObject({ day: z.iso.date().describe('A local day in the owner\'s zone.') });
export type DeviceDayArgs = z.infer<typeof deviceDayArgsSchema>;

export const getHealthBaselinesArgsSchema = z.strictObject({ signals: z.array(healthReadSignalSchema.exclude(HEALTH_READS_WITHOUT_BASELINE)).min(1).max(8) });
export type GetHealthBaselinesArgs = z.infer<typeof getHealthBaselinesArgsSchema>;

// query_health: aggregates over the owner's whole health history (waldo.health_aggregate) or per-day, per-source rows
// (waldo.health_daily_read). Aggregates only, never readings. HRV and wrist temperature name their method so methods never
// blend. The database checks the same bounds; this schema refuses a bad query before the call.
export const HEALTH_QUERY_METRICS = ['sleep_duration', 'sleep_efficiency', 'sleep_midpoint', 'overnight_hrv', 'resting_heart_rate', 'daylight_duration', 'movement_duration', 'heart_rate_window', 'hrv_window',
  'spo2', 'respiratory_rate', 'steps_window', 'active_energy_window', 'workout', 'wrist_temperature', 'walking_heart_rate_average', 'vo2_max', 'heart_rate_recovery', 'mindful_duration',
  'body_mass', 'body_fat_percentage', 'lean_body_mass', 'stand_hour', 'nutrition',
  'flights_climbed_window', 'basal_energy_window', 'total_energy_window', 'move_time_window', 'stand_time_window', 'wheelchair_pushes_window', 'water_window', 'caffeine_window', 'fiber_window', 'sugar_window', 'sodium_window', 'saturated_fat_window', 'cholesterol_window', 'alcoholic_drinks_window', 'walking_speed_window', 'walking_step_length_window', 'walking_asymmetry_window', 'walking_double_support_window', 'running_speed_window', 'cycling_speed_window', 'speed_window', 'steps_cadence_window', 'cycling_cadence_window', 'environmental_audio_window', 'headphone_audio_window', 'physical_effort_window', 'height', 'body_mass_index', 'waist_circumference', 'bone_mass', 'body_water_mass', 'basal_metabolic_rate', 'body_temperature', 'basal_body_temperature', 'blood_glucose', 'atrial_fibrillation_burden', 'six_minute_walk_distance', 'walking_steadiness', 'stair_ascent_speed', 'stair_descent_speed', 'breathing_disturbances', 'uv_exposure', 'blood_pressure', 'health_alert', 'ecg', 'state_of_mind', 'heart_rate_bins_window',
  // WHOOP's own scores (method 'whoop' on each daily row), naps, skin temperature and WHOOP's maximum heart rate estimate.
  'provider_recovery', 'provider_day_strain', 'provider_sleep_need', 'provider_sleep_performance', 'provider_sleep_consistency', 'nap', 'skin_temperature', 'max_heart_rate'] as const;
// health_daily_read answers numeric day values only: no workouts, nutrition, or the wrapping sleep midpoint.
const DAILY_METRICS = HEALTH_QUERY_METRICS.filter(metric => metric !== 'workout' && metric !== 'nutrition' && metric !== 'sleep_midpoint');
type QueryMetric = typeof HEALTH_QUERY_METRICS[number];
// The tool's args name the metric list once, on `metric`; the second metric and the daily signals take the same names, checked here,
// so the definition the model reads each round carries the long list a single time.
const isQueryMetric = (value: string): value is QueryMetric => (HEALTH_QUERY_METRICS as readonly string[]).includes(value);
const isDailyMetric = (value: string): value is typeof DAILY_METRICS[number] => (DAILY_METRICS as readonly string[]).includes(value);
const METHODED: readonly string[] = ['overnight_hrv', 'hrv_window', 'wrist_temperature'];
const healthDay = z.iso.date();
const healthMethod = z.enum(['rmssd', 'sdnn', 'absolute', 'baseline_delta']);
const methodFits = (row: Readonly<{ metric: string; method?: string | undefined }>) => METHODED.includes(row.metric) === (row.method !== undefined);
const DAY_MS = 86_400_000;
const spanDays = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY_MS;

export const healthAggregateQuerySchema = z.strictObject({
  metric: z.enum(HEALTH_QUERY_METRICS),
  method: healthMethod.optional(),
  from: healthDay,
  to: healthDay,
  grain: z.enum(['day', 'week', 'month', 'dow', 'hour']),
  stats: z.array(z.enum(['mean', 'median', 'p10', 'p90', 'count', 'trend'])).min(1).max(6),
  compare: z.strictObject({ metric: z.enum(HEALTH_QUERY_METRICS), method: healthMethod.optional(), lag_days: z.int().min(-30).max(30) }).refine(methodFits, { error: 'HRV and wrist temperature name their method' }).optional(),
}).refine(methodFits, { error: 'HRV and wrist temperature name their method', path: ['method'] })
  .refine(query => { const span = spanDays(query.from, query.to); return span >= 0 && (query.grain !== 'day' || span <= 399) && query.from >= '1970-01-01'; }, { error: 'window out of range: day grain covers at most 400 days', path: ['to'] })
  .refine(query => query.metric !== 'sleep_midpoint' || query.grain === 'day', { error: 'sleep_midpoint is by day only', path: ['grain'] });
export type HealthAggregateQuery = z.infer<typeof healthAggregateQuerySchema>;

// The tool's args are flat: a loaded tool definition is replayed inside a tool-search round, and the scribe's depth bound
// for model context leaves no room for nested objects in the schema.
export const queryHealthArgsSchema = z.strictObject({
  view: z.enum(['aggregate', 'daily', 'form']).describe('aggregate: one metric bucketed by grain. daily: per day, source and method rows for up to eight signals. form: one day\'s Form curve, measured points so far and, for today, projected points for the rest of it; from and to are that day.'),
  from: healthDay,
  to: healthDay,
  metric: z.enum(HEALTH_QUERY_METRICS).optional().describe('aggregate only.'),
  method: healthMethod.optional().describe('Required for overnight_hrv, hrv_window and wrist_temperature; never otherwise.'),
  grain: z.enum(['day', 'week', 'month', 'dow', 'hour']).optional().describe('aggregate only. day covers at most 400 days; week, month, dow and hour any window, so month reads the whole history in one call.'),
  stats: z.array(z.enum(['mean', 'median', 'p10', 'p90', 'count', 'trend'])).min(1).max(6).optional().describe('aggregate only.'),
  compare_metric: z.string().refine(isQueryMetric, { error: 'not a health metric' }).optional().describe('aggregate only: a second metric to correlate with, shifted by lag_days. Takes the names metric takes.'),
  compare_method: healthMethod.optional(),
  lag_days: z.int().min(-30).max(30).optional(),
  signals: z.array(z.string().refine(isDailyMetric, { error: 'not a daily health metric' })).min(1).max(8).optional().describe('daily only. Names metric takes, except workout, nutrition and sleep_midpoint.'),
}).superRefine((args, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  const span = spanDays(args.from, args.to);
  if (args.view === 'form') {
    if ([args.metric, args.method, args.grain, args.stats, args.compare_metric, args.compare_method, args.lag_days, args.signals].some(value => value !== undefined)) fail('form takes only from and to');
    if (args.from !== args.to) fail('form reads one day: from and to are that day');
    return;
  }
  if (args.view === 'daily') {
    if (!args.signals) fail('daily needs signals');
    if ([args.metric, args.method, args.grain, args.stats, args.compare_metric, args.compare_method, args.lag_days].some(value => value !== undefined)) fail('daily takes only from, to and signals');
    if (span < 0 || span > 399) fail('daily covers at most 400 days per call');
    return;
  }
  if (args.signals) fail('signals is for daily');
  if (!args.metric || !args.grain || !args.stats) { fail('aggregate needs metric, grain and stats'); return; }
  if (!methodFits({ metric: args.metric, method: args.method })) fail('HRV and wrist temperature name their method');
  if ((args.compare_metric === undefined) !== (args.lag_days === undefined)) fail('compare_metric and lag_days go together');
  if (args.compare_metric !== undefined && !methodFits({ metric: args.compare_metric, method: args.compare_method })) fail('HRV and wrist temperature name their method');
  if (args.compare_metric === undefined && args.compare_method !== undefined) fail('compare_method needs compare_metric');
  if (span < 0 || args.from < '1970-01-01' || (args.grain === 'day' && span > 399)) fail('window out of range: day grain covers at most 400 days');
  if (args.metric === 'sleep_midpoint' && args.grain !== 'day') fail('sleep_midpoint is by day only');
});
export type QueryHealthArgs = z.infer<typeof queryHealthArgsSchema>;

export const requestPhoneSyncArgsSchema = z.strictObject({
  topics: z.array(appSyncTopicV1Schema).min(1).max(5),
  reason: z.string().trim().min(1).max(200),
});
export type RequestPhoneSyncArgs = z.infer<typeof requestPhoneSyncArgsSchema>;
