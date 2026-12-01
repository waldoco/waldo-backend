import type { Admission, ClassState, DailyPushBudget, DeliveryCandidate, PushClass } from '@waldo/contracts';
import { DELIVERY_POLICY } from '@waldo/contracts';
import { localIso } from '../channels/reminders';

// What the delivery gate still keeps: how many times each once-ever (lifetime) class went out, so it is sent once. Per-class
// daily counts, event cooldowns, sub-kind counts, the daily push budget, exempt telemetry and held candidates are no longer
// written (one loop). Their tables stay until the clean week, and the forget purge still clears them.
export class DeliveryGateStore {
  constructor(private readonly sql: SqlStorage) {}

  readClassState(userId: string, candidate: DeliveryCandidate, _now?: number, _timezone?: string): ClassState {
    const pushClass = candidate.push_class;
    if (DELIVERY_POLICY[pushClass].cap_scope !== 'lifetime') return {};
    const row = this.sql.exec<{ count: number }>('SELECT COALESCE(sum(count), 0) AS count FROM class_state WHERE user_id = ? AND push_class = ?',
      userId, pushClass).one();
    return { [pushClass]: { count: row.count, last_sent_at: null } };
  }

  /** @deprecated the counted push budget is retired; reads what an earlier build wrote, for callers still passing it. */
  readBudget(userId: string, now: number, timezone = 'UTC'): DailyPushBudget {
    const localDate = localIso(now, timezone).slice(0, 10);
    const row = this.sql.exec<{ sends_total: number; exempt_sends: number }>(
      'SELECT sends_total, exempt_sends FROM daily_push_budget WHERE user_id = ? AND local_date = ?', userId, localDate).toArray()[0];
    return { local_date: localDate, sends_total: row?.sends_total ?? 0, exempt_sends: row?.exempt_sends ?? 0, class_state: {} };
  }

  // Counts a sent once-ever class; nothing else is counted.
  applyAdmission(userId: string, _candidate: DeliveryCandidate, admission: Admission, now: number, timezone = 'UTC'): void {
    if (admission.verdict !== 'send' && admission.verdict !== 'degrade') return;
    const pushClass: PushClass = admission.stamped.push_class;
    if (DELIVERY_POLICY[pushClass].cap_scope !== 'lifetime') return;
    this.sql.exec(`INSERT INTO class_state (user_id, local_date, push_class, count, last_sent_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(user_id, local_date, push_class) DO UPDATE SET count = count + 1, last_sent_at = excluded.last_sent_at`,
      userId, localIso(now, timezone).slice(0, 10), pushClass, now);
  }
}
