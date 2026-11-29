import { describe, expect, it } from 'vitest';
import { baselineFor, type DailyRow } from '../src/health/baselines';
import { shiftDay } from '../src/health/scores/time';

// Synthetic values only.
const rows = (signal: string, source: string, start: string, values: readonly (number | null)[]): DailyRow[] =>
  values.flatMap((value, i) => value === null ? [] : [{ source, signal, day: shiftDay(start, i), n: 1, mean: value, sum: value, newest: value }]);

describe('health baselines', () => {
  it('finds the normal from the 28 days before, the robust deviation, and the same week last year', () => {
    const today = '2026-11-29';
    const window = Array.from({ length: 28 }, (_, i) => 50 + (i % 5));
    const data = [...rows('overnight_hrv', 'healthkit', shiftDay(today, -28), [...window, 40]), ...rows('overnight_hrv', 'healthkit', shiftDay(today, -367), [60, 62, 64, 66, 68, 70, 72])];
    const result = baselineFor(data, 'overnight_hrv', 'mean', today);
    expect(result).toMatchObject({ source: 'healthkit', value: 40, normal: { median: 52, mad: 1, days: 28, window_days: 28 }, last_year: { mean: 66, days: 7 } });
    expect(result.deviation).toBeCloseTo(-8.09, 1);
  });

  it('says nothing it cannot back: too few days, no spread, no year-ago data', () => {
    const today = '2026-11-29';
    const thin = baselineFor(rows('steps_window', 'healthkit', shiftDay(today, -3), [1, 2, 3, 4]), 'steps_window', 'sum', today);
    expect(thin).toMatchObject({ value: 4, normal: null, deviation: null, last_year: null });
    const flat = baselineFor(rows('spo2', 'oura', shiftDay(today, -10), Array(11).fill(97)), 'spo2', 'mean', today);
    expect(flat).toMatchObject({ normal: { median: 97, mad: 0 }, deviation: null });
    expect(baselineFor([], 'spo2', 'mean', today)).toMatchObject({ source: null, value: null, normal: null });
  });

  it('reads one source per signal, the one with the most days', () => {
    const today = '2026-11-29';
    const data = [...rows('resting_heart_rate', 'whoop', shiftDay(today, -10), Array(11).fill(55)), ...rows('resting_heart_rate', 'healthkit', today, [70])];
    expect(baselineFor(data, 'resting_heart_rate', 'mean', today)).toMatchObject({ source: 'whoop', value: 55 });
  });
});

describe('health baselines keep methods apart', () => {
  it('never blends two HRV methods into one normal', () => {
    const today = '2026-11-29';
    const rmssd = rows('overnight_hrv', 'healthkit', shiftDay(today, -10), Array(11).fill(50)).map(row => ({ ...row, method: 'rmssd' }));
    const sdnn = rows('overnight_hrv', 'healthkit', shiftDay(today, -3), [90, 90, 90, 90]).map(row => ({ ...row, method: 'sdnn' }));
    expect(baselineFor([...rmssd, ...sdnn], 'overnight_hrv', 'mean', today)).toMatchObject({ method: 'rmssd', value: 50, normal: { median: 50 } });
  });
});

describe('readHealthBaselines', () => {
  it('checks consent, reads a year back, drops sources without consent, and refuses what it cannot fold', async () => {
    const { readHealthBaselines } = await import('../src/tools/live/health');
    const clock = { now: () => new Date('2026-11-29T12:00:00Z'), timezone: 'UTC' } as never;
    const asked: unknown[] = [];
    const days = [...rows('resting_heart_rate', 'healthkit', '2026-11-19', Array(11).fill(55)), ...rows('resting_heart_rate', 'whoop', '2026-11-01', Array(29).fill(60))];
    const book = { consent: async () => ({ kind: 'granted' as const, sources: new Set(['healthkit']) }), series: async () => null, daily: async (range: unknown) => { asked.push(range); return { access: 'granted', days }; } };
    const result = await readHealthBaselines(book, clock, ['resting_hr']);
    expect(asked).toEqual([{ from: '2025-11-24', to: '2026-11-29', signals: ['resting_heart_rate'] }]);
    expect(result).toMatchObject({ state: 'available', baselines: [{ signal: 'resting_hr', source: 'healthkit', value: 55 }] });
    expect(await readHealthBaselines({ ...book, consent: async () => ({ kind: 'consent_withdrawn' as const }) }, clock, ['resting_hr'])).toEqual({ state: 'unavailable', reason: 'consent_withdrawn' });
    expect(await readHealthBaselines(book, clock, ['food_energy' as never])).toEqual({ state: 'unavailable', reason: 'unsupported' });
    expect(await readHealthBaselines(book, clock, ['sleep_deep', 'sleep_midpoint'])).toEqual({ state: 'unavailable', reason: 'unsupported' });
  });
});

describe('newest-folded signals', () => {
  it('reads the newest value of a day, as get_health does, not the mean of a night and a nap', () => {
    const today = '2026-11-29';
    const nights = rows('sleep_duration', 'healthkit', shiftDay(today, -8), Array(8).fill(420));
    const withNap = [...nights, { source: 'healthkit', signal: 'sleep_duration', day: today, n: 2, mean: 240, sum: 480, newest: 420 }];
    expect(baselineFor(withNap, 'sleep_duration', 'newest', today)).toMatchObject({ value: 420 });
  });
});
