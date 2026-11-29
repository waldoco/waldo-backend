import { afterEach, describe, expect, it, vi } from 'vitest';
import { produceHealthScores } from '../src/health/producer';
import { dailyScoresFor } from '../src/health/scores';

// The producer logs no line for a written derived row. Synthetic owners.
const NOW = Date.parse('2026-03-20T12:00:00Z');
const TODAY = '2026-03-20';
const READ_AT = '2026-03-20T12:00:00.000123Z';
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hour: number) => `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Sample = Record<string, unknown>;
const sample = (signal: string, day: string, over: Sample): Sample => ({ signal, day, utc_offset_minutes: 0, timezone: 'UTC', value: 1, ...over });
const dayOfReadings = (day: string, i: number): Sample[] => [
  sample('sleep_duration', day, { start_at: at(addDays(day, -1), 23), end_at: at(day, 7), value: 450 + ((i * 7919) % 13 - 6) * 3, method: 'asleep_duration' }),
  sample('sleep_midpoint', day, { start_at: at(addDays(day, -1), 23), end_at: at(day, 7), value: 180, method: 'sleep_midpoint' }),
  sample('overnight_hrv', day, { start_at: at(addDays(day, -1), 23), end_at: at(day, 7), value: 55 + (i % 5), method: 'rmssd' }),
  sample('resting_heart_rate', day, { start_at: at(day, 3), end_at: at(day, 4), value: 56 + (i % 3) }),
];
const series = (nights: number) => ({
  access: 'granted', read_at: READ_AT,
  sources: [{ source: 'apple', consent_epoch: 3, truncated: false, samples: Array.from({ length: nights }, (_, i) => dayOfReadings(addDays(TODAY, -i), i)).flat() }],
});
const run = async (flag: string | undefined, nights: number, answer: unknown = { written: true }) => {
  const lines: Record<string, unknown>[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { try { lines.push(JSON.parse(String(line))); } catch { /* not a record */ } });
  const samples = series(nights);
  const outcome = await produceHealthScores({
    readSeries: async range => ({ ...samples, sources: samples.sources.map(x => ({ ...x, samples: x.samples.filter(e => range.signals.includes(String(e.signal))) })) }),
    writeContext: async () => answer,
    compute: dailyScoresFor(flag),
  }, { now: NOW, timezone: 'UTC' });
  spy.mockRestore();
  return { outcome, logged: lines.filter(line => line.hop === 'health_scores') };
};
afterEach(() => vi.restoreAllMocks());

describe('the producer logs nothing for a written row', () => {
  // A successful write is routine (lane C's log-volume pass); refusals and failures surface through the outcome instead.
  it('logs no health_scores line for a successful write, provisional or personal', async () => {
    for (const [flag, nights] of [['1', 5], ['1', 25], [undefined, 25]] as const) {
      const { outcome, logged } = await run(flag, nights);
      expect(logged, `${flag}:${nights}`).toEqual([]);
      expect(JSON.stringify(outcome)).toContain('written');
    }
  });
  it('writes no line for a write that was refused, stale or failed', async () => {
    for (const answer of [{ error: 'invalid_request' }, { error: 'consent_required' }, { written: false, stale: true }, null]) {
      expect((await run('1', 5, answer)).logged, JSON.stringify(answer)).toEqual([]);
    }
  });
});
