import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { applyDayPlan, dayPlanBook } from '../src/channels/day-cards';
import { sleepJustEnded, wakeFreshMs, wakeNoteStillFresh } from '../src/health/wake-notice';
import { nightScoredToday } from '../src/health/wakes';
import { sanitise } from '../src/scribe/sanitiser';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';

const FRESH = wakeFreshMs(undefined);
const night = (endMs: number, extra: Record<string, unknown> = {}) => ({
  sample_id: `sleep-${endMs}`, revision: 1, signal: 'sleep_duration', unit: 'minutes', value: 420,
  start_at: new Date(endMs - 8 * 3_600_000).toISOString(), end_at: new Date(endMs).toISOString(), day: '2026-11-04', utc_offset_minutes: 330, ...extra,
});

describe('a night that just ended', () => {
  const now = Date.parse('2026-11-04T01:30:00Z');
  it('is one whose last asleep interval ended within the configured window', () => {
    expect(FRESH).toBe(180 * 60_000);
    expect(sleepJustEnded([night(now - 10 * 60_000)], now, FRESH)).toBe(true);
    expect(sleepJustEnded([night(now - FRESH + 60_000)], now, FRESH)).toBe(true);
    expect(sleepJustEnded([night(now + 2 * 60_000)], now, FRESH)).toBe(true);
    expect(sleepJustEnded([night(now - 60 * 60_000)], now, wakeFreshMs('30'))).toBe(false);
    for (const raw of ['', ' ', '0', '-5', '1.5', 'soon']) expect([raw, wakeFreshMs(raw)]).toEqual([raw, FRESH]);
  });

  it('reads the last asleep interval over the sample end, so in-bed time after waking does not count as sleep', () => {
    const asleepEnd = now - 4 * 3_600_000;
    const withContext = night(now - 5 * 60_000, { sleep_context: {
      source_ref: 'watch', session_ref: 's1', waking_day: '2026-11-04', reducer_version: 'asleep-interval-union.v1', contributor_ids: ['a', 'b'],
      intervals: [
        { contributor_id: 'a', start_at: new Date(asleepEnd - 6 * 3_600_000).toISOString(), end_at: new Date(asleepEnd).toISOString(), kind: 'asleep' },
        { contributor_id: 'b', start_at: new Date(asleepEnd).toISOString(), end_at: new Date(now - 5 * 60_000).toISOString(), kind: 'in_bed' },
      ] } });
    expect(sleepJustEnded([withContext], now, FRESH)).toBe(false);
  });

  it('is not an old night, a future night, another signal or a malformed sample', () => {
    expect(sleepJustEnded([night(now - FRESH - 60_000)], now, FRESH)).toBe(false);
    expect(sleepJustEnded([night(now + 30 * 60_000)], now, FRESH)).toBe(false);
    expect(sleepJustEnded([{ ...night(now - 60_000), signal: 'steps_window', unit: 'count' }], now, FRESH)).toBe(false);
    expect(sleepJustEnded([0, null, { signal: 'sleep_duration' }], now, FRESH)).toBe(false);
    expect(sleepJustEnded([], now, FRESH)).toBe(false);
  });
});

let sequence = 0;
const owner = (tz: string, at: number, run: (scheduler: Scheduler, book: ReturnType<typeof dayPlanBook>) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`wake-brief-unit-${sequence++}`)), async (_instance, state) => {
    ensureSchema(state.storage);
    await run(new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => at }), dayPlanBook(state.storage.sql));
  });

describe('the wake waits for the recompute that read the night', () => {
  const noted = Date.parse('2026-11-04T01:30:00Z');
  it('a note is taken only by a run that started after the upload, and only while the night is fresh', () => {
    expect(wakeNoteStillFresh(noted, noted + 60_000, FRESH)).toBe(true);
    expect(wakeNoteStillFresh(noted, noted, FRESH)).toBe(true);
    expect(wakeNoteStillFresh(noted, noted - 1, FRESH)).toBe(false);
    expect(wakeNoteStillFresh(noted, noted + FRESH + 1, FRESH)).toBe(false);
    for (const absent of [undefined, null, 'soon', Number.NaN]) expect(wakeNoteStillFresh(absent, noted + 60_000, FRESH)).toBe(false);
  });

  const context = (day: string, recovery: unknown) => ({ context: { id: 'ctx', day, recovery, basis: [{ source: 'apple', consent_epoch: 1 }], drivers: [] }, previous: null });
  it('today\'s scored Recovery is the night; yesterday\'s row, an unscored one, no row or an unreadable one is not', () => {
    expect(nightScoredToday(context('2026-11-04', { zone: 'good', score: 60 }), '2026-11-04')).toBe(true);
    expect(nightScoredToday(context('2026-11-03', { zone: 'good', score: 60 }), '2026-11-04')).toBe(false);
    expect(nightScoredToday(context('2026-11-04', { reason: 'missing_sleep' }), '2026-11-04')).toBe(false);
    expect(nightScoredToday(null, '2026-11-04')).toBe(false);
    expect(nightScoredToday('not a row', '2026-11-04')).toBe(false);
  });
});

describe('the owner\'s day for unasked messages', () => {
  it('opens at the planned Brief across the London clock change, and at the Brief\'s delivery once it went out', async () => {
    // 25 Oct 2026: London falls back at 02:00 BST to 01:00 GMT, so the local day is 25 hours long.
    const london = 'Europe/London', before = Date.parse('2026-10-24T23:30:00Z');
    await owner(london, before, async (scheduler, book) => {
      await applyDayPlan(scheduler, book, london, before, [{ card: 'card:brief', time: '08:00', reason: 'routine' }]);
      expect(scheduler.read('card:brief')?.due_at).toBe(Date.parse('2026-10-25T08:00:00Z'));
      expect(book.window('2026-10-25', london)).toEqual({ opens: Date.parse('2026-10-25T08:00:00Z'), closes: Date.parse('2026-10-25T21:30:00Z') });
      book.delivered('2026-10-25', 'card:brief', 'row-1', Date.parse('2026-10-25T06:10:00Z'));
      expect(book.window('2026-10-25', london).opens).toBe(Date.parse('2026-10-25T06:10:00Z'));
    });
  });
});

describe('a time-blocked day plan in Waldo\'s words', () => {
  it('a laid-out Brief passes the owner-reply and outbox policies, so its times are not taken for readings', () => {
    const text = ['The Daily Brief', 'A focused day with one big moment: the investor call at three.', '',
      '8–10:30am Deep work: finish the Q3 deck', '12:30–1:15pm Lunch and a walk', '3–3:45pm Investor call', '11am–1pm Offsite prep'].join('\n');
    for (const destination of ['owner_reply', 'outbox'] as const) {
      const result = sanitise({ payload: [{ role: 'assistant', content: text }], destination, source_taint: null, canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'] });
      expect([destination, result.ok]).toEqual([destination, true]);
    }
  });
});
