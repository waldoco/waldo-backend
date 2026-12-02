import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { healthChangeBook } from '../src/health/change-facts';
import { WORKOUT_FRESH_MS } from '../src/health/wake-notice';

// What the owner object keeps so a health change reaches the loop as one fact however many uploads find it: days, reason
// codes and times, never a figure. Synthetic values only.
const NOW = Date.parse('2026-10-21T03:30:00Z'); // 09:00 in Kolkata
const DAY = '2026-10-21';

let sequence = 0;
const withBook = <T>(work: (book: ReturnType<typeof healthChangeBook>, sql: SqlStorage) => Promise<T> | T) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`health-change-facts-${sequence++}`)), async (_instance, state) =>
    work(healthChangeBook(state.storage.sql), state.storage.sql));

describe('what the change book keeps about a wake', () => {
  it('marks a wake once a day, however many uploads find it, and a new local day is a new wake', async () => {
    await withBook(book => {
      expect(book.markOnce(DAY, NOW, 'sleep_debt_building')).toBe(true);
      expect(book.markOnce(DAY, NOW + 60_000, 'sleep_debt_building')).toBe(false);
      expect(book.markOnce(DAY, NOW + 60_000, 'driver_appeared')).toBe(true);
      expect(book.markOnce('2026-10-22', NOW + 60_000, 'sleep_debt_building')).toBe(true);
    });
  });

  it('wakes once per workout: a workout mark within three hours of the last one is refused on any day, across midnight and a DST night', async () => {
    await withBook(book => {
      // 23:20 on day D in Kolkata, then the same workout re-sent (or its effort rating added) at 00:15 on D+1.
      const late = Date.parse('2026-10-21T17:50:00Z'), resent = Date.parse('2026-10-21T18:45:00Z');
      expect(book.markOnce(DAY, late, 'workout_ended')).toBe(true);
      expect(book.markOnce('2026-10-22', resent, 'workout_ended')).toBe(false);
      expect(book.markOnce('2026-10-22', resent, 'sleep_debt_building')).toBe(true);
      // A workout three hours later is a new one, and the next day's first.
      expect(book.markOnce('2026-10-22', late + WORKOUT_FRESH_MS, 'workout_ended')).toBe(true);
      // The gap is in epoch time, so the night London's clocks go back (25 Oct) neither shortens nor lengthens it.
      const beforeChange = Date.parse('2026-10-25T00:30:00Z'), afterChange = Date.parse('2026-10-25T02:20:00Z');
      expect(book.markOnce('2026-10-25', beforeChange, 'workout_ended')).toBe(true);
      expect(book.markOnce('2026-10-25', afterChange, 'workout_ended')).toBe(false);
      expect(book.markOnce('2026-10-25', beforeChange + WORKOUT_FRESH_MS, 'workout_ended')).toBe(false);
      expect(book.markOnce('2026-10-26', beforeChange + WORKOUT_FRESH_MS, 'workout_ended')).toBe(true);
    });
  });

  it('a zone change marked for a day refuses the same reason again that day', async () => {
    await withBook(book => {
      book.mark(DAY, NOW);
      expect(book.markOnce(DAY, NOW + 60_000, 'zone_change')).toBe(false);
      expect(book.markOnce(DAY, NOW + 60_000, 'load_jump')).toBe(true);
    });
  });

  it('forgets the wakes of days long gone', async () => {
    await withBook((book, sql) => {
      book.markOnce('2026-10-10', NOW - 11 * 86_400_000, 'load_jump');
      book.markOnce(DAY, NOW, 'load_jump');
      expect(sql.exec('SELECT day FROM health_trigger_wakes').toArray()).toEqual([{ day: DAY }]);
    });
  });

  it('keeps nothing but days, codes and times, in the table rows written before kept', async () => {
    await withBook((book, sql) => {
      for (const reason of ['sleep_debt_building', 'driver_appeared', 'driver_far', 'load_jump'] as const) book.markOnce(DAY, NOW, reason);
      expect(sql.exec('SELECT name FROM pragma_table_info(\'health_trigger_wakes\') ORDER BY cid').toArray().map(column => column.name)).toEqual(['day', 'reason', 'at', 'taken']);
      expect(sql.exec('SELECT DISTINCT reason FROM health_trigger_wakes ORDER BY reason').toArray().map(row => row.reason)).toEqual(['driver_appeared', 'driver_far', 'load_jump', 'sleep_debt_building']);
    });
  });
});
