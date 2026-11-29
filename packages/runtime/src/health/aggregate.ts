import { z } from 'zod';

// The query tool's answer from waldo.health_aggregate (migration 20261129150000): counts, means, medians, p10 and p90, a trend
// slope per day and Pearson's r, never readings. The query schema lives with the tool's args in contracts.
export { healthAggregateQuerySchema, type HealthAggregateQuery } from '@waldo/contracts';

const stat = z.number().nullable().optional();
export const healthAggregateAnswerSchema = z.object({
  access: z.enum(['granted', 'consent_withdrawn', 'consent_required']),
  metric: z.string(), grain: z.string(), from: z.string(), to: z.string(),
  buckets: z.array(z.strictObject({ key: z.string(), n: z.int(), mean: stat, median: stat, p10: stat, p90: stat })),
  trend: z.strictObject({ slope_per_day: stat, n: z.int() }).optional(),
  compare: z.strictObject({ metric: z.string(), lag_days: z.int(), r: stat, n: z.int() }).optional(),
});
export type HealthAggregateAnswer = z.infer<typeof healthAggregateAnswerSchema>;
