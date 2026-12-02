import { describe, expect, it } from 'vitest';
import {
  checkHealthChangeV1, HEALTH_MORE_KINDS_REVISION_V1, HEALTH_MORE_SIGNALS_V1, HEALTH_MORE_SUM_SIGNALS_V1, HEALTH_MORE_MEAN_SIGNALS_V1, HEALTH_MORE_POINT_SIGNALS_V1,
  healthIngestV1Schema, healthSampleV1Schema, healthSignalV1Schema,
} from './health-ingest';

// Synthetic readings. Health revision 22: the kinds beyond revisions 1 to 21, in the owner's health plane under their existing consent.
const common = { sample_id: 'HK:more-1', revision: 1, day: '2026-10-10', start_at: '2026-10-10T06:00:00+05:30', end_at: '2026-10-10T06:05:00+05:30', utc_offset_minutes: 330 };
const hour = { ...common, start_at: '2026-10-10T06:00:00+05:30', end_at: '2026-10-10T07:00:00+05:30' };
const ok = (sample: unknown) => healthSampleV1Schema.safeParse(sample).success;
const batch = (samples: unknown[]) => ({ request_id: 'health-upload-more1', source: 'apple', consent_epoch: 1, timezone: 'Asia/Kolkata', anchor_before: null, anchor_after: 'opaque-anchor-1', samples, deletions: [] });

describe('health revision 22: more kinds from the phone\'s health store', () => {
  it('is revision 22 and every kind it adds is a signal the backend knows', () => {
    expect(HEALTH_MORE_KINDS_REVISION_V1).toBe(22);
    for (const signal of HEALTH_MORE_SIGNALS_V1) expect(healthSignalV1Schema.safeParse(signal).success, signal).toBe(true);
    expect(HEALTH_MORE_SIGNALS_V1).not.toContain('cycle_record');
    expect(healthSignalV1Schema.safeParse('cycle_record').success).toBe(false);
  });

  it('takes an hourly total, a total that must be whole, and refuses a wrong unit, a range and a part-hour window', () => {
    expect(ok({ ...hour, signal: 'water_window', unit: 'millilitres', value: 250 })).toBe(true);
    expect(ok({ ...hour, signal: 'flights_climbed_window', unit: 'count', value: 4 })).toBe(true);
    for (const bad of [
      { ...hour, signal: 'water_window', unit: 'litres', value: 250 },
      { ...hour, signal: 'water_window', unit: 'millilitres', value: 25_000 },
      { ...hour, signal: 'flights_climbed_window', unit: 'count', value: 4.5 },
      { ...common, signal: 'water_window', unit: 'millilitres', value: 250 },
      { ...hour, signal: 'water_window', unit: 'millilitres', value: 250, label: 'my bottle' },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('takes an hourly mean with its low, high and count, and refuses a mean outside its range', () => {
    const walking = { ...hour, signal: 'walking_speed_window', unit: 'metres_per_second', value: 1.3, min: 0.9, max: 1.6, n_samples: 7 };
    expect(ok(walking)).toBe(true);
    for (const bad of [{ ...walking, value: 2 }, { ...walking, min: undefined }, { ...walking, n_samples: 0 }, { ...walking, unit: 'kilometres_per_hour' }]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('takes a single reading in its unit and refuses a unit mistake', () => {
    expect(ok({ ...common, signal: 'height', unit: 'metres', value: 1.78 })).toBe(true);
    expect(ok({ ...common, signal: 'blood_glucose', unit: 'millimoles_per_litre', value: 5.4 })).toBe(true);
    for (const bad of [{ ...common, signal: 'height', unit: 'metres', value: 178 }, { ...common, signal: 'height', unit: 'centimetres', value: 1.78 }, { ...common, signal: 'body_temperature', unit: 'celsius', value: 98.6 }]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('takes blood pressure with a diastolic below the systolic, and refuses the reverse', () => {
    const pressure = { ...common, signal: 'blood_pressure', unit: 'millimetres_of_mercury', value: 118, diastolic: 76 };
    expect(ok(pressure)).toBe(true);
    for (const bad of [{ ...pressure, diastolic: 130 }, { ...pressure, diastolic: undefined }, { ...pressure, value: 20 }]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('takes the watch\'s alerts and ECG result, the platform\'s own mood words, and refuses free text and unknown kinds', () => {
    expect(ok({ ...common, signal: 'health_alert', unit: 'count', value: 1, kind: 'irregular_rhythm' })).toBe(true);
    expect(ok({ ...common, signal: 'ecg', unit: 'count', value: 1, classification: 'sinus_rhythm', avg_hr_bpm: 64 })).toBe(true);
    expect(ok({ ...common, signal: 'state_of_mind', unit: 'valence', value: 0.4, kind: 'daily_mood', labels: ['calm', 'content'], associations: ['work'] })).toBe(true);
    for (const bad of [
      { ...common, signal: 'health_alert', unit: 'count', value: 1, kind: 'panic' },
      { ...common, signal: 'ecg', unit: 'count', value: 1, classification: 'sinus_rhythm', voltages: [0.1, 0.2] },
      { ...common, signal: 'state_of_mind', unit: 'valence', value: 0.4, kind: 'daily_mood', labels: ['Feeling great about the board call'], associations: [] },
      { ...common, signal: 'state_of_mind', unit: 'valence', value: 1.4, kind: 'daily_mood', labels: [], associations: [] },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('takes a coarse workout route that counts its points and runs forward in time, and refuses one that does not', () => {
    const route = { ...common, signal: 'workout_route', unit: 'count', value: 3, workout_id: 'HK:workout-9', points: [[0, 12.9716, 77.5946], [60, 12.9721, 77.5951], [120, 12.9729, 77.5960]] };
    expect(ok(route)).toBe(true);
    for (const bad of [{ ...route, value: 2 }, { ...route, points: [[60, 12.9, 77.5], [0, 12.9, 77.5], [120, 12.9, 77.5]] }, { ...route, points: [[0, 95, 77.5], [60, 12.9, 77.5], [120, 12.9, 77.5]] }, { ...route, altitude: 900 }]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('reads through one change at a time: a bad route is that reading\'s rejection, an unknown signal is unsupported, and a batch of the new kinds parses', () => {
    expect(checkHealthChangeV1('sample', 0, { ...common, signal: 'height', unit: 'metres', value: 178 })).toMatchObject({ ok: false, rejection: { signal: 'height', reason: 'invalid_sample' } });
    expect(checkHealthChangeV1('sample', 1, { ...common, signal: 'cycle_record', unit: 'count', value: 1 })).toMatchObject({ ok: false, rejection: { signal: null, reason: 'unsupported_signal' } });
    expect(healthIngestV1Schema.safeParse(batch([{ ...hour, signal: 'water_window', unit: 'millilitres', value: 250 }, { ...common, signal: 'height', unit: 'metres', value: 1.78 }])).success).toBe(true);
  });

  it('keeps the kinds tables whole: each has a unit and a range', () => {
    for (const table of [HEALTH_MORE_SUM_SIGNALS_V1, HEALTH_MORE_MEAN_SIGNALS_V1, HEALTH_MORE_POINT_SIGNALS_V1]) {
      for (const rule of Object.values(table) as { unit: string; min: number; max: number }[]) expect(rule.unit.length > 0 && rule.max > rule.min).toBe(true);
    }
  });
});
