import { describe, expect, it } from 'vitest';
import { requestPhoneSyncArgsSchema, deviceDayArgsSchema, getHealthBaselinesArgsSchema, personViewArgsSchema, whatsNewSinceArgsSchema } from './deep-reads';

describe('deep read args', () => {
  it('whats_new_since: defaults, narrows by kind, rejects bad input', () => {
    expect(whatsNewSinceArgsSchema.parse({})).toEqual({ cursor: 0, limit: 50 });
    expect(whatsNewSinceArgsSchema.safeParse({ cursor: 4, kinds: ['mail'] }).success).toBe(true);
    expect(whatsNewSinceArgsSchema.safeParse({ cursor: -1 }).success).toBe(false);
    expect(whatsNewSinceArgsSchema.safeParse({ kinds: ['secret'] }).success).toBe(false);
    expect(whatsNewSinceArgsSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(whatsNewSinceArgsSchema.safeParse({ extra: 1 }).success).toBe(false);
  });
  it('person_view: needs an email or a name', () => {
    expect(personViewArgsSchema.safeParse({ emails: ['a@example.com'] }).success).toBe(true);
    expect(personViewArgsSchema.safeParse({ name: 'Priya' }).success).toBe(true);
    expect(personViewArgsSchema.safeParse({}).success).toBe(false);
    expect(personViewArgsSchema.safeParse({ emails: ['not-an-email'] }).success).toBe(false);
    expect(personViewArgsSchema.safeParse({ name: 'ab' }).success).toBe(false);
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
    expect(getHealthBaselinesArgsSchema.safeParse({ signals: Array(9).fill('hrv') }).success).toBe(false);
  });
  it('request_phone_sync: known topics and a reason', () => {
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['health'], reason: 'owner asked about last night' }).success).toBe(true);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: [], reason: 'x' }).success).toBe(false);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['mail'], reason: 'x' }).success).toBe(false);
    expect(requestPhoneSyncArgsSchema.safeParse({ topics: ['health'] }).success).toBe(false);
  });
});
