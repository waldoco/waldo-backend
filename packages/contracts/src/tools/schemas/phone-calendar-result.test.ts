import { describe, expect, it } from 'vitest';
import { queryPhoneCalendarResultSchema } from './reads';

// The phone calendar read's result: at most eight phones, numbered 1 to 8, as the owner object keeps at most eight installs.
// Synthetic phones and events.
const phone = (n: number) => ({ phone: n, observed_at: '2026-11-27T02:00:00.000Z', age_minutes: 30 * n, times_only: false, complete: true });
const event = { phone: 1, calendar: 'Work', account_type: 'exchange', start: '2026-11-27T04:00:00Z', end: '2026-11-27T05:00:00Z', all_day: false, title: 'Ops review', availability: 'busy', may_be_on_google: true };
const result = (phones: number, extra: object = {}) => ({ state: 'available', from: '2026-11-27T00:00:00.000Z', to: '2026-11-28T00:00:00.000Z',
  phones: Array.from({ length: phones }, (_, i) => phone(i + 1)), events: [event], more: 0, on_google: 0, google_compared: false, ...extra });
const valid = (value: unknown) => queryPhoneCalendarResultSchema.safeParse(value).success;

describe('query_phone_calendar result', () => {
  it('takes eight phones, never a ninth', () => {
    expect(valid(result(8))).toBe(true);
    expect(valid(result(9))).toBe(false);
    expect(valid(result(8, { events: [{ ...event, phone: 9 }] }))).toBe(false);
  });
  it('takes a calendar with no name and refuses what the phone could not have sent', () => {
    expect(valid(result(1, { events: [{ ...event, calendar: null }] }))).toBe(true);
    expect(valid(result(1, { events: [{ ...event, title: 'x'.repeat(301) }] }))).toBe(false);
    expect(valid(result(1, { events: [{ ...event, title: '' }] }))).toBe(false);
    expect(valid(result(1, { events: [{ ...event, account_type: 'outlook' }] }))).toBe(false);
  });
});
