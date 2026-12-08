import { describe, expect, it } from 'vitest';
import { CHECK_UP_SUMMARY_MAX_CHARS, DEFAULT_CHECK_UP_SETTINGS, checkUpSettingsSchema, recordCheckUpArgsSchema, setCheckUpsArgsSchema } from './check-ups';

describe('check-up settings', () => {
  it('start on, meetings included, with nothing yet said by the owner', () => {
    expect(checkUpSettingsSchema.parse(DEFAULT_CHECK_UP_SETTINGS)).toEqual({ on: true, meetings: 'unasked', activity: true, other: true });
  });

  it('set_check_ups takes any one change, a never entry or a check-again', () => {
    expect(setCheckUpsArgsSchema.safeParse({ on: false }).success).toBe(true);
    expect(setCheckUpsArgsSchema.safeParse({ meetings: 'allowed' }).success).toBe(true);
    expect(setCheckUpsArgsSchema.parse({ never: { event_id: 'abc_20261205', title: 'Standup' } })).toEqual({ never: { event_id: 'abc_20261205', title: 'Standup', series: false } });
    expect(setCheckUpsArgsSchema.safeParse({ check_again: 'abc' }).success).toBe(true);
  });

  it('set_check_ups refuses no change, putting meetings back to unasked, a blank title and unknown fields', () => {
    expect(setCheckUpsArgsSchema.safeParse({}).success).toBe(false);
    expect(setCheckUpsArgsSchema.safeParse({ meetings: 'unasked' }).success).toBe(false);
    expect(setCheckUpsArgsSchema.safeParse({ never: { event_id: 'abc', title: '  ' } }).success).toBe(false);
    expect(setCheckUpsArgsSchema.safeParse({ cap: 3 }).success).toBe(false);
  });
});

describe('record_check_up', () => {
  const record = { event_id: 'abc', title: 'Run', category: 'activity', outcome: 'happened', basis: 'verified', summary: 'Ran 5 km.' };
  it('takes what a check-up found, with the sources defaulting to none', () => {
    expect(recordCheckUpArgsSchema.parse(record)).toEqual({ ...record, sources: [] });
    expect(recordCheckUpArgsSchema.safeParse({ ...record, event_id: 'sleep:2026-12-05', title: 'Sleep', category: 'sleep', sources: ['watch'] }).success).toBe(true);
  });

  it('refuses an unknown outcome, basis or source, and a blank or long summary', () => {
    expect(recordCheckUpArgsSchema.safeParse({ ...record, outcome: 'failed' }).success).toBe(false);
    expect(recordCheckUpArgsSchema.safeParse({ ...record, basis: 'guessed' }).success).toBe(false);
    expect(recordCheckUpArgsSchema.safeParse({ ...record, sources: ['fitbit'] }).success).toBe(false);
    expect(recordCheckUpArgsSchema.safeParse({ ...record, summary: ' ' }).success).toBe(false);
    expect(recordCheckUpArgsSchema.safeParse({ ...record, summary: 's'.repeat(CHECK_UP_SUMMARY_MAX_CHARS + 1) }).success).toBe(false);
  });
});
