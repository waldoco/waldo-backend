import { describe, expect, it } from 'vitest';
import { formRoute } from '../src/output/form-route';

// Every value is synthetic.
const NOW = Date.parse('2026-03-20T14:30:00Z');
const TODAY = '2026-03-20';
const READ_AT = '2026-03-20T14:30:00.000123Z';
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hour: number) => `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const wobble = (i: number, amp: number) => ((i * 7919) % 13 - 6) / 6 * amp;
type Sample = Record<string, unknown>;
const sample = (signal: string, day: string, over: Sample): Sample => ({ signal, day, utc_offset_minutes: 0, timezone: 'UTC', value: 1, ...over });
// Asleep 23:00 to 07:00, then an hourly window of heart rate, movement and daylight for each hour that has ended.
const dayOfReadings = (day: string, i: number, hours: number): Sample[] => [
  sample('sleep_duration', day, { start_at: at(addDays(day, -1), 23), end_at: at(day, 7), value: 450 + wobble(i, 20), method: 'asleep_duration' }),
  sample('sleep_midpoint', day, { start_at: at(addDays(day, -1), 23), end_at: at(day, 7), value: 180, method: 'sleep_midpoint' }),
  sample('overnight_hrv', day, { start_at: at(addDays(day, -1), 23), end_at: at(day, 7), value: 55 + wobble(i, 6), method: 'rmssd' }),
  sample('resting_heart_rate', day, { start_at: at(day, 3), end_at: at(day, 4), value: 56 + wobble(i, 2) }),
  ...Array.from({ length: hours }, (_, hour) => [
    sample('heart_rate_window', day, { start_at: at(day, hour), end_at: at(day, hour + 1), value: 70 + wobble(hour + i, 2) }),
    sample('movement_duration', day, { start_at: at(day, hour), end_at: at(day, hour + 1), value: 12 + wobble(hour + i, 2) }),
    sample('daylight_duration', day, { start_at: at(day, hour), end_at: at(day, hour + 1), value: 20 + wobble(hour + i, 2) }),
  ]).flat(),
];
// Today read at 14:30 holds the hours 0 to 14; the days before it are whole.
const series = (nights = 20) => ({
  access: 'granted', read_at: READ_AT,
  sources: [{ source: 'apple', consent_epoch: 3, truncated: false, samples: Array.from({ length: nights }, (_, i) => dayOfReadings(addDays(TODAY, -i), i, i === 0 ? 15 : 24)).flat() }],
});

describe('GET /app/v1/form', () => {
  const deps = (raw: unknown | Error) => ({ readSeries: async () => { if (raw instanceof Error) throw raw; return raw; }, busy: async () => null, timezone: 'UTC', now: NOW });
  it('serves Form now, one curve to bedtime, windows and how sure it is, with no parts', async () => {
    const response = await formRoute(deps(series()));
    expect(response.status).toBe(200);
    const view = await response.json() as Record<string, unknown> & { form: number | null; curve: unknown[]; windows: { kind: string }[]; confidence: string | null };
    expect(view.form).not.toBeNull();
    expect(view.curve.length).toBeGreaterThan(1);
    expect(view.windows.length).toBeGreaterThan(0);
    expect(['high', 'medium', 'low']).toContain(view.confidence);
    expect(Object.keys(view).sort()).toEqual(['age', 'confidence', 'curve', 'day', 'form', 'note', 'recovery', 'time_zone', 'weight_by_hour', 'windows']);
  });
  it('no readings today is 404, a failed read is 503', async () => {
    expect((await formRoute(deps({ access: 'granted', read_at: READ_AT, sources: [] }))).status).toBe(404);
    expect((await formRoute(deps(new Error('down')))).status).toBe(503);
  });
});
