import { describe, expect, it } from 'vitest';
import { FOCUS_KEY, focusReport, morningAt, nextTurn, nightFact, nightLine, nightWatch, REPORT_LATE_MS } from '../src/channels/night';
import { interruptBook, type InterruptLimits } from '../src/channels/interruptions';

// NIGHT_RULE's facts: whether it is night for the owner right now, from their phone's focus and, without a fresh focus, from
// the health plane's yes or no about their usual sleep. Code states the fact; what is urgent enough for night is the model's.
const NOW = Date.parse('2026-11-28T18:00:00Z'); // 23:30 in Kolkata
const ZONE = 'Asia/Kolkata';
const ago = (minutes: number) => NOW - minutes * 60_000;
const kv = () => {
  const map = new Map<string, unknown>();
  return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); }, delete: (key: string) => map.delete(key), map };
};
// The owner's day: Brief at 07:30, Close at 21:30, local.
const window = (day: string) => ({ opens: Date.parse(`${day}T07:30:00+05:30`), closes: Date.parse(`${day}T21:30:00+05:30`) });

describe('the night fact', () => {
  const until = NOW + 3_600_000;
  it('a sleep focus in force is night, whatever the sleep pattern says', () => {
    expect(nightFact({ state: 'sleeping', until }, false, NOW)).toEqual({ night: true, source: 'focus' });
  });
  it('a focus past its turn of the day no longer counts', () => {
    expect(nightFact({ state: 'sleeping', until: NOW }, null, NOW)).toEqual({ night: false, source: 'none' });
    expect(nightFact({ state: 'sleeping', until: NOW }, true, NOW)).toEqual({ night: true, source: 'sleep' });
  });
  it('without a focus in force, the health plane\'s yes or no about usual sleep decides', () => {
    expect(nightFact(undefined, true, NOW)).toEqual({ night: true, source: 'sleep' });
    expect(nightFact(undefined, false, NOW)).toEqual({ night: false, source: 'sleep' });
  });
  it('a focus turned off is not night, even inside usual sleep: the owner is up', () => {
    expect(nightFact({ state: 'off', until }, true, NOW)).toEqual({ night: false, source: 'focus' });
    expect(nightFact({ state: 'focused', until }, true, NOW)).toEqual({ night: false, source: 'focus' });
  });
  it('no focus and no sleep pattern is no signal: the owner\'s day holds as before', () => {
    expect(nightFact(undefined, null, NOW)).toEqual({ night: false, source: 'none' });
  });
});

describe('the turns of the owner\'s day', () => {
  it('the morning is the next Brief, before or after midnight', () => {
    expect(morningAt(NOW, ZONE, window)).toBe(Date.parse('2026-11-29T07:30:00+05:30'));
    expect(morningAt(Date.parse('2026-11-29T03:00:00+05:30'), ZONE, window)).toBe(Date.parse('2026-11-29T07:30:00+05:30'));
  });
  it('a focus holds until the next Brief or Close, whichever comes first', () => {
    expect(nextTurn(NOW, ZONE, window)).toBe(Date.parse('2026-11-29T07:30:00+05:30'));
    expect(nextTurn(Date.parse('2026-11-29T05:00:00+05:30'), ZONE, window)).toBe(Date.parse('2026-11-29T07:30:00+05:30'));
    expect(nextTurn(Date.parse('2026-11-28T15:00:00+05:30'), ZONE, window)).toBe(Date.parse('2026-11-28T21:30:00+05:30'));
  });
});

describe('the phone\'s focus report', () => {
  const until = Date.parse('2026-11-29T07:30:00+05:30');
  it('each timely report replaces the one in force; the row keeps the state and its turn, never when the phone saw it', () => {
    const store = kv();
    expect(focusReport(store, { state: 'sleeping', at: '2026-11-28T23:25:00+05:30' }, NOW, until)).toEqual({ ok: true, state: 'sleeping', changed: true });
    expect(store.map.get(FOCUS_KEY)).toEqual({ state: 'sleeping', until });
    expect(focusReport(store, { state: 'sleeping', at: '2026-11-28T23:28:00+05:30' }, NOW, until)).toEqual({ ok: true, state: 'sleeping', changed: false });
    expect(focusReport(store, { state: 'off', at: '2026-11-28T23:29:00+05:30' }, NOW, until)).toEqual({ ok: true, state: 'off', changed: true });
    expect([...store.map.keys()]).toEqual([FOCUS_KEY]);
    expect(JSON.stringify([...store.map.values()])).not.toContain(String(Date.parse('2026-11-28T23:25:00+05:30')));
  });
  it('a report that arrives late changes nothing and is answered with the focus in force, off when none is', () => {
    const store = kv();
    const late = new Date(NOW - REPORT_LATE_MS - 60_000).toISOString();
    expect(focusReport(store, { state: 'sleeping', at: late }, NOW, until)).toEqual({ ok: true, state: 'off', changed: false });
    expect(store.map.size).toBe(0);
    focusReport(store, { state: 'sleeping', at: new Date(NOW).toISOString() }, NOW, until);
    expect(focusReport(store, { state: 'off', at: late }, NOW, until)).toEqual({ ok: true, state: 'sleeping', changed: false });
  });
  it('a report from further ahead than a little clock drift is refused', () => {
    expect(focusReport(kv(), { state: 'sleeping', at: '2026-11-29T01:00:00+05:30' }, NOW, until)).toEqual({ ok: false });
  });
});

describe('the night line a run reads', () => {
  it('says night, that only what cannot wait goes, and to give the reason in end_run; never a time', () => {
    for (const source of ['focus', 'sleep'] as const) {
      const line = nightLine({ night: true, source });
      expect(line).toContain('night for the owner');
      expect(line).toContain('cannot wait for the morning');
      expect(line).toContain('open_loop');
      expect(line).toContain('end_run');
      expect(line).not.toMatch(/\d/);
    }
  });
  it('says plainly when there is no signal and the owner\'s day holds, and nothing in the day', () => {
    expect(nightLine({ night: false, source: 'none' })).toContain('Brief to Close');
    expect(nightLine({ night: false, source: 'sleep' })).toBe('');
    expect(nightLine({ night: false, source: 'focus' })).toBe('');
  });
});

describe('the watch keeps only the yes or no, in memory, and reads the health plane again when it goes stale', () => {
  it('starts with no signal, learns the answer, and stores nothing', async () => {
    let reads = 0;
    const store = kv();
    const watch = nightWatch({ kv: store, now: () => NOW, timezone: () => ZONE, read: async (zone) => { reads += 1; expect(zone).toBe(ZONE); return { night: true }; } });
    expect(watch.fact()).toEqual({ night: false, source: 'none' });
    await watch.settled();
    expect(watch.fact()).toEqual({ night: true, source: 'sleep' });
    expect(reads).toBe(1);
    expect(store.map.size).toBe(0);
  });
  it('an answer that is not a yes, a no or null, or a failed read, is no signal', async () => {
    for (const read of [async () => ({ night: 'maybe', start: 1380 }), async () => { throw new Error('down'); }, async () => null]) {
      const watch = nightWatch({ kv: kv(), now: () => NOW, timezone: () => ZONE, read });
      watch.fact(); await watch.settled();
      expect(watch.fact()).toEqual({ night: false, source: 'none' });
    }
  });
});

describe('unasked messages at night', () => {
  const limits: InterruptLimits = { perDay: Number.POSITIVE_INFINITY, urgentPerDay: 0 };
  const book = (night: boolean) => interruptBook(kv(), { now: () => NOW, timezone: () => ZONE, ownerSpokeSince: () => false, night: () => night });
  it('hold what is not urgent until the morning, and let what the model judged urgent go', () => {
    expect(book(true).hold({ consent: true, quiet: false, asks: false, urgent: false, limits })).toBe('closed');
    expect(book(true).hold({ consent: true, quiet: false, asks: false, urgent: true, limits })).toBeNull();
  });
  it('owner-set quiet hours and consent still win over urgency', () => {
    expect(book(true).hold({ consent: true, quiet: true, asks: false, urgent: true, limits })).toBe('quiet');
    expect(book(true).hold({ consent: false, quiet: false, asks: false, urgent: true, limits })).toBe('consent');
  });
  it('in the day nothing changes, and a book with no night rule is as before', () => {
    expect(book(false).hold({ consent: true, quiet: false, asks: false, urgent: false, limits })).toBeNull();
    expect(interruptBook(kv(), { now: () => NOW, timezone: () => ZONE, ownerSpokeSince: () => false }).hold({ consent: true, quiet: false, closed: true, asks: false, urgent: true, limits })).toBe('closed');
  });
});
