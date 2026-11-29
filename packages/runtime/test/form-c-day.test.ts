import { describe, expect, it } from 'vitest';
import { formCInputOf, formDay } from '../src/health/scores/form-c-day';
import type { DayRecord, HourlyBucket } from '../src/health/scores/types';

// form.v11 from synthetic days. Every value is synthetic.
const TARGET = '2026-03-20';
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const wobble = (i: number, amp: number) => ((i * 7919) % 13 - 6) / 6 * amp;
const at = (day: string, hour: number) => new Date(Date.parse(`${day}T00:00:00Z`) + hour * 3_600_000).toISOString();
type Shape = (hour: number) => Partial<HourlyBucket>;
const bucket = (day: string, hour: number, i: number, shape: Shape): HourlyBucket => ({
  startAt: at(day, hour), heartRate: 70 + wobble(hour + i, 2), hrvReadings: [{ value: 50 + wobble(hour + i, 3), method: 'rmssd' }],
  daylightMinutes: 20 + wobble(hour + i, 2), movementMinutes: 12 + wobble(hour + i, 2), activeEnergyKcal: null, ...shape(hour),
});
const day = (i: number, through = 24, shape: Shape = () => ({})): DayRecord => {
  const d = addDays(TARGET, -i);
  return {
    day: d, timezone: 'UTC',
    sleep: { startAt: at(addDays(d, -1), 22), endAt: at(d, 8), asleepMinutes: 450 + wobble(i, 20), midpointMinute: 180 + wobble(i, 15) },
    overnightHrv: [{ value: 55 + wobble(i, 6), method: 'rmssd' }], restingHeartRate: [{ value: 56 + wobble(i, 2), method: 'overnight_resting' }],
    hourly: Array.from({ length: through }, (_, hour) => bucket(d, hour, i, shape)), workouts: [], demand: null,
  };
};
const earlier = Array.from({ length: 20 }, (_, k) => day(k + 1));
const read = (today: DayRecord, asOf = at(TARGET, 17)) => formDay({ today, earlier, sleepNeedMinutes: null, asOf, feel: null, debtBuilding: false });

describe('form.v11 from the owner\'s days', () => {
  it('is available on a full ordinary day, measured, with high confidence', () => {
    expect(read(day(0, 18))).toMatchObject({ state: 'available', algorithm_version: 'form.v11', basis: 'measured', confidence: 'high' });
  });
  it('more daylight than usual today never lowers it', () => {
    const usual = read(day(0, 18)), bright = read(day(0, 18, () => ({ daylightMinutes: 50 })));
    if (usual.state !== 'available' || bright.state !== 'available') throw new Error('unavailable');
    expect(bright.score).toBeGreaterThanOrEqual(usual.score);
  });
  it('is unavailable when the newest hour is more than six hours old', () => {
    expect(read(day(0, 6), at(TARGET, 14))).toMatchObject({ state: 'unavailable', reason: 'stale_inputs' });
  });
  it('reads HRV against the same method only', () => {
    const mixed = day(0, 18, () => ({ hrvReadings: [{ value: 30, method: 'sdnn' }] }));
    expect(formCInputOf({ today: mixed, earlier, sleepNeedMinutes: null, asOf: at(TARGET, 17), feel: null, debtBuilding: false }).strain).toMatchObject({ hrvZ: null });
  });
});
