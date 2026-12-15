import { describe, expect, it } from 'vitest';
import { queryHealthArgsSchema, requestPhoneSyncArgsSchema, deviceDayArgsSchema, getHealthBaselinesArgsSchema, personViewArgsSchema, toldTodayArgsSchema, whatsNewSinceArgsSchema } from './deep-reads';

describe('deep read args', () => {
  it('whats_new_since: defaults, narrows by kind, rejects bad input', () => {
    expect(whatsNewSinceArgsSchema.parse({})).toEqual({ cursor: 0, limit: 50 });
    expect(whatsNewSinceArgsSchema.safeParse({ cursor: 4, kinds: ['mail'] }).success).toBe(true);
    expect(whatsNewSinceArgsSchema.safeParse({ cursor: -1 }).success).toBe(false);
    expect(whatsNewSinceArgsSchema.safeParse({ kinds: ['secret'] }).success).toBe(false);
    expect(whatsNewSinceArgsSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(whatsNewSinceArgsSchema.safeParse({ extra: 1 }).success).toBe(false);
  });
  it('told_today: an optional cursor, nothing else', () => {
    expect(toldTodayArgsSchema.parse({})).toEqual({});
    expect(toldTodayArgsSchema.safeParse({ cursor: 50 }).success).toBe(true);
    expect(toldTodayArgsSchema.safeParse({ cursor: -1 }).success).toBe(false);
    expect(toldTodayArgsSchema.safeParse({ day: '2026-11-30' }).success).toBe(false);
  });
  it('person_view: needs a People-map person, an email or a name', () => {
    expect(personViewArgsSchema.safeParse({ emails: ['a@example.com'] }).success).toBe(true);
    expect(personViewArgsSchema.safeParse({ name: 'Priya' }).success).toBe(true);
    expect(personViewArgsSchema.safeParse({ name: 'Jo' }).success).toBe(true);
    expect(personViewArgsSchema.safeParse({ person: 12 }).success).toBe(true);
    expect(personViewArgsSchema.safeParse({}).success).toBe(false);
    expect(personViewArgsSchema.safeParse({ person: 0 }).success).toBe(false);
    expect(personViewArgsSchema.safeParse({ emails: ['not-an-email'] }).success).toBe(false);
    expect(personViewArgsSchema.safeParse({ name: 'J' }).success).toBe(false);
  });
  it('device_day: one ISO day', () => {
    expect(deviceDayArgsSchema.safeParse({ day: '2026-11-29' }).success).toBe(true);
    expect(deviceDayArgsSchema.safeParse({ day: '29/11/2026' }).success).toBe(false);
    expect(deviceDayArgsSchema.safeParse({}).success).toBe(false);
  });
  it('get_health_baselines: known signals, at most eight', () => {
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: ['hrv', 'resting_hr'] }).success).toBe(true);
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: [] }).success).toBe(false);
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: ['mood'] }).success).toBe(false);
    // WHOOP's scores and the other reads of health revision 24 have no stored day value to take a baseline of.
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: ['whoop_recovery'] }).success).toBe(false);
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: ['naps', 'sleep'] }).success).toBe(false);
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: Array(9).fill('hrv') }).success).toBe(false);
  });
  it('query_health: aggregate or daily, flat, within the stated limits', () => {
    const aggregate = { view: 'aggregate', metric: 'steps_window', from: '2020-01-01', to: '2026-11-29', grain: 'week', stats: ['mean', 'trend'] };
    const daily = { view: 'daily', from: '2026-01-01', to: '2026-11-29', signals: ['sleep_duration'] };
    expect(queryHealthArgsSchema.safeParse(aggregate).success).toBe(true);
    // form reads one day, and takes nothing else.
    expect(queryHealthArgsSchema.safeParse({ view: 'form', from: '2026-11-29', to: '2026-11-29' }).success).toBe(true);
    expect(queryHealthArgsSchema.safeParse({ view: 'form', from: '2026-11-28', to: '2026-11-29' }).success).toBe(false);
    expect(queryHealthArgsSchema.safeParse({ view: 'form', from: '2026-11-29', to: '2026-11-29', metric: 'sleep_duration' }).success).toBe(false);
    expect(queryHealthArgsSchema.safeParse({ view: 'form', from: '2026-11-29', to: '2026-11-29', signals: ['spo2'] }).success).toBe(false);
    expect(queryHealthArgsSchema.safeParse({ ...aggregate, metric: 'overnight_hrv', method: 'rmssd', grain: 'dow', compare_metric: 'resting_heart_rate', lag_days: 1 }).success).toBe(true);
    expect(queryHealthArgsSchema.safeParse(daily).success).toBe(true);
    // The kinds of health revision 22: named once on metric, taken by the second metric and the daily signals, never a route.
    expect(queryHealthArgsSchema.safeParse({ ...aggregate, metric: 'water_window', compare_metric: 'walking_speed_window', lag_days: 0 }).success).toBe(true);
    expect(queryHealthArgsSchema.safeParse({ ...daily, signals: ['height', 'blood_pressure', 'water_window'] }).success).toBe(true);
    // Health revision 24: WHOOP's own scores, naps, skin temperature and WHOOP's maximum heart rate, by their stored names.
    expect(queryHealthArgsSchema.safeParse({ ...aggregate, metric: 'provider_day_strain', compare_metric: 'provider_recovery', lag_days: 1 }).success).toBe(true);
    expect(queryHealthArgsSchema.safeParse({ ...daily, signals: ['provider_recovery', 'provider_sleep_need', 'nap', 'skin_temperature', 'max_heart_rate'] }).success).toBe(true);
    for (const bad of [{ ...aggregate, metric: 'whoop_recovery' }, { ...daily, signals: ['whoop_strain'] }, { ...aggregate, metric: 'provider_recovery', method: 'whoop' }]) expect(queryHealthArgsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    for (const bad of [
      {},
      { ...aggregate, metric: 'workout_route' },
      { ...aggregate, compare_metric: 'workout_route', lag_days: 0 },
      { ...daily, signals: ['workout_route'] },
      { ...aggregate, signals: ['spo2'] },
      { ...aggregate, grain: 'day' },
      { ...aggregate, metric: 'sleep_midpoint' },
      { ...aggregate, metric: 'overnight_hrv' },
      { ...aggregate, compare_metric: 'spo2' },
      { ...aggregate, compare_metric: 'spo2', lag_days: 31 },
      { ...aggregate, stats: undefined },
      { ...daily, from: '2024-01-01' },
      { ...daily, signals: ['workout'] },
      { ...daily, signals: Array(9).fill('spo2') },
      { ...daily, metric: 'spo2' },
      { ...daily, extra: 1 },
    ]) expect(queryHealthArgsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it('request_phone_sync: known topics and a reason', () => {
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['health'], reason: 'owner asked about last night' }).success).toBe(true);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: [], reason: 'x' }).success).toBe(false);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['mail'], reason: 'x' }).success).toBe(false);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['health'] }).success).toBe(false);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['health_ingest', 'phone_calendar', 'contacts'], reason: 'the owner asked what is next' }).success).toBe(true);
  });
});
