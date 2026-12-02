import { WORKOUT_FRESH_MS } from './wake-notice';
import type { HealthWakeReason } from './wakes';

type Sql = Pick<SqlStorage, 'exec'>;
// A wake is kept only to refuse the same one again on its day; a day's label does not come back after this.
export const HEALTH_WAKE_KEEP_MS = 3 * 24 * 60 * 60_000;

// Which health changes already reached the loop as a fact, by owner-local day and reason, so the same change is one fact
// however many uploads find it. Value-free: a day, a reason code and a time. The table keeps the name the retired health
// trigger gave it, so rows written before stay read.
export const healthChangeBook = (sql: Sql) => {
  sql.exec('CREATE TABLE IF NOT EXISTS health_trigger_wakes (day TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, taken INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, reason))');
  return {
    // A zone change, unless the caller names another reason; the same day marked again is one row.
    mark(day: string, at: number, reason: HealthWakeReason = 'zone_change'): void {
      sql.exec('DELETE FROM health_trigger_wakes WHERE at < ?', at - HEALTH_WAKE_KEEP_MS);
      sql.exec('INSERT INTO health_trigger_wakes (day, reason, at) VALUES (?, ?, ?) ON CONFLICT (day, reason) DO UPDATE SET at = max(at, excluded.at), taken = 0', day, reason, at);
    },
    // A wake that is not a zone change: marked once per reason per owner-local day, however many uploads find it. False when
    // this day already had it. A workout is also one wake however many days it spans: an upload after midnight that re-sends
    // it, or adds its effort rating, finds the mark within the workout's freshness.
    markOnce(day: string, at: number, reason: HealthWakeReason): boolean {
      sql.exec('DELETE FROM health_trigger_wakes WHERE at < ?', at - HEALTH_WAKE_KEEP_MS);
      if (sql.exec('SELECT 1 FROM health_trigger_wakes WHERE day = ? AND reason = ?', day, reason).toArray().length > 0) return false;
      if (reason === 'workout_ended' && sql.exec('SELECT 1 FROM health_trigger_wakes WHERE reason = ? AND at > ?', reason, at - WORKOUT_FRESH_MS).toArray().length > 0) return false;
      sql.exec('INSERT INTO health_trigger_wakes (day, reason, at) VALUES (?, ?, ?)', day, reason, at);
      return true;
    },
  };
};
export type HealthChangeBook = ReturnType<typeof healthChangeBook>;
