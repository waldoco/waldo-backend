import { z } from 'zod';

// The query tool's input to waldo.health_aggregate (migration 20261129150000): one metric over a window, bucketed by a grain,
// with the statistics asked for and optionally a lagged comparison with a second metric. Aggregates only come back: counts,
// means, medians, p10 and p90, a trend slope per day and Pearson's r, never readings. HRV and wrist temperature name their
// method, so methods never blend. The database checks the same bounds; this schema refuses a bad query before the call.
const METRICS = ['sleep_duration', 'sleep_efficiency', 'sleep_midpoint', 'overnight_hrv', 'resting_heart_rate', 'daylight_duration', 'movement_duration', 'heart_rate_window', 'hrv_window',
  'spo2', 'respiratory_rate', 'steps_window', 'active_energy_window', 'workout', 'wrist_temperature', 'walking_heart_rate_average', 'vo2_max', 'heart_rate_recovery', 'mindful_duration',
  'body_mass', 'body_fat_percentage', 'lean_body_mass', 'stand_hour', 'nutrition'] as const;
const METHODED: readonly string[] = ['overnight_hrv', 'hrv_window', 'wrist_temperature'];
const day = z.iso.date();
const method = z.enum(['rmssd', 'sdnn', 'absolute', 'baseline_delta']);
const methodFits = (row: Readonly<{ metric: string; method?: string | undefined }>) => METHODED.includes(row.metric) === (row.method !== undefined);
const DAY_MS = 86_400_000;

export const healthAggregateQuerySchema = z.strictObject({
  metric: z.enum(METRICS),
  method: method.optional(),
  from: day,
  to: day,
  grain: z.enum(['day', 'week', 'dow', 'hour']),
  stats: z.array(z.enum(['mean', 'median', 'p10', 'p90', 'count', 'trend'])).min(1).max(6),
  compare: z.strictObject({ metric: z.enum(METRICS), method: method.optional(), lag_days: z.int().min(-30).max(30) }).refine(methodFits, { error: 'HRV and wrist temperature name their method' }).optional(),
}).refine(methodFits, { error: 'HRV and wrist temperature name their method', path: ['method'] })
  .refine(query => { const span = (Date.parse(query.to) - Date.parse(query.from)) / DAY_MS; return span >= 0 && (query.grain !== 'day' || span <= 399) && query.from >= '1970-01-01'; }, { error: 'window out of range', path: ['to'] });
export type HealthAggregateQuery = z.infer<typeof healthAggregateQuerySchema>;

const stat = z.number().nullable().optional();
export const healthAggregateAnswerSchema = z.object({
  access: z.enum(['granted', 'consent_withdrawn', 'consent_required']),
  metric: z.string(), grain: z.string(), from: z.string(), to: z.string(),
  buckets: z.array(z.strictObject({ key: z.string(), n: z.int(), mean: stat, median: stat, p10: stat, p90: stat })),
  trend: z.strictObject({ slope_per_day: stat, n: z.int() }).optional(),
  compare: z.strictObject({ metric: z.string(), lag_days: z.int(), r: stat, n: z.int() }).optional(),
});
export type HealthAggregateAnswer = z.infer<typeof healthAggregateAnswerSchema>;
