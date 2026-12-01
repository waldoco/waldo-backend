import { describe, expect, it } from 'vitest';
import { healthAggregateQuerySchema } from '../src/health/aggregate';
import { healthReadBook } from '../src/tools/live/health';

import type { HealthAggregateQuery } from '../src/health/aggregate';
const query: HealthAggregateQuery = { metric: 'steps_window', from: '2026-11-02', to: '2026-11-15', grain: 'week', stats: ['mean', 'trend'] };

describe('health aggregate query', () => {
  it('accepts a bounded query and refuses one that blends methods, runs too long or asks for rows', () => {
    expect(healthAggregateQuerySchema.safeParse(query).success).toBe(true);
    expect(healthAggregateQuerySchema.safeParse({ ...query, metric: 'overnight_hrv', method: 'rmssd', compare: { metric: 'resting_heart_rate', lag_days: 1 } }).success).toBe(true);
    expect(healthAggregateQuerySchema.safeParse({ ...query, grain: 'month', from: '1990-01-01' }).success).toBe(true);
    for (const bad of [{ ...query, metric: 'overnight_hrv' }, { ...query, grain: 'day', from: '2025-01-01' }, { ...query, from: '1960-01-01' }, { ...query, stats: ['max'] },
      { ...query, compare: { metric: 'hrv_window', lag_days: 1 } }, { ...query, compare: { metric: 'spo2', lag_days: 31 } }, { ...query, rows: true }]) {
      expect(healthAggregateQuerySchema.safeParse(bad).success).toBe(false);
    }
  });

  it('calls the signed aggregate read once with the parsed query and returns aggregates, or a closed error', async () => {
    const calls: string[] = [];
    const answer = { access: 'granted', metric: 'steps_window', grain: 'week', from: '2026-11-02', to: '2026-11-15', buckets: [{ key: '2026-11-02', n: 2, mean: 2000 }], trend: { slope_per_day: 300, n: 3 } };
    const book = healthReadBook(async (fn, message, args) => { calls.push(`${fn}|${message.split('.').slice(0, 3).join('.')}|${args.p_payload}`); return answer; }, 'o1');
    expect(await book.aggregate!(query)).toEqual(answer);
    expect(calls).toEqual([`health_aggregate|health.aggregate.o1|${JSON.stringify(query)}`]);
    expect(await book.aggregate!({ ...query, grain: 'minute' } as never)).toEqual({ error: 'invalid_request' });
    expect(calls).toHaveLength(1);
    expect(await healthReadBook(async () => ({ rows: [1, 2, 3] }), 'o1').aggregate!(query)).toEqual({ error: 'read_failed' });
    expect(await healthReadBook(async () => { throw new Error('down'); }, 'o1').aggregate!(query)).toEqual({ error: 'read_failed' });
  });
});
