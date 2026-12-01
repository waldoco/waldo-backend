import type { ApprovalDecision } from './approvals';

// An approved send waits UNDO_SEND_HOLD_MS before it goes, so the owner can take it back. Every move out of `held` is one
// compare-and-claim on that status: the wake claims it to send (held → uncertain, the same pre-effect claim an approval makes),
// an undo claims it to stop it (held → undone), and a send that can no longer go is closed (held → failed). Whichever claims
// first wins; the loser changes nothing. Synchronous, with nothing between a write and its changes() read.
export type SendHold = Readonly<{
  hold(id: string, surface: string, describe: string): ApprovalDecision | 'lost' | null;
  claim(id: string): boolean;
  undo(id: string): boolean;
  close(id: string): boolean;
  due(surface: string): readonly string[];
  next(): number | null;
  sending(holdUntil: number | null, describe: string): ApprovalDecision;
}>;

// A due wake releases a few at a time, the earliest first; the rest wait for the next pass.
const RELEASE_BATCH = 10;

export const sendHold = (sql: SqlStorage, deps: Readonly<{ now(): number; holdMs?: () => number; holdBy?: (at: number) => void }>): SendHold => {
  const moved = (from: string, to: string, id: string) => {
    sql.exec('UPDATE ledger SET status = ?, decided_at = ? WHERE id = ? AND status = ?', to, deps.now(), id, from);
    return sql.exec<{ moved: number }>('SELECT changes() AS moved').one().moved === 1;
  };
  const sending = (holdUntil: number | null, describe: string): ApprovalDecision => {
    const seconds = Math.max(1, Math.ceil(((holdUntil ?? deps.now()) - deps.now()) / 1000));
    return { toast: 'Sending', message: `Sending in ${seconds} s: ${describe}. Undo stops it; after that it can't be taken back.` };
  };
  return {
    // null: no hold is set, so the caller claims and sends at once. 'lost': the card was no longer open to hold.
    hold(id, surface, describe) {
      const ms = deps.holdMs?.() ?? 0;
      if (!(ms > 0)) return null;
      const until = deps.now() + ms;
      sql.exec("UPDATE ledger SET status = 'held', decided_at = ?, hold_until = ?, held_on = ? WHERE id = ? AND status = 'open'", deps.now(), until, surface, id);
      if (sql.exec<{ held: number }>('SELECT changes() AS held').one().held !== 1) return 'lost';
      deps.holdBy?.(until);
      return sending(until, describe);
    },
    claim: id => moved('held', 'uncertain', id),
    undo: id => moved('held', 'undone', id),
    close: id => moved('held', 'failed', id),
    due: surface => sql.exec<{ id: string }>("SELECT id FROM ledger WHERE status = 'held' AND held_on = ? AND hold_until <= ? ORDER BY hold_until, created_at LIMIT ?", surface, deps.now(), RELEASE_BATCH)
      .toArray().map(row => row.id),
    next: () => sql.exec<{ at: number | null }>("SELECT MIN(hold_until) AS at FROM ledger WHERE status = 'held'").one().at,
    sending,
  };
};

// The surfaces whose desks have held sends due now, for the owner object's wake to release each through its own desk.
export const heldSurfaces = (sql: SqlStorage, now: number): readonly string[] =>
  sql.exec<{ held_on: string }>("SELECT DISTINCT held_on FROM ledger WHERE status = 'held' AND hold_until <= ? AND held_on IS NOT NULL", now).toArray().map(row => row.held_on);

// The wake's release: each surface's due sends through that surface's desk, so a receipt goes where the owner approved; then the
// due key follows the earliest send still held, or goes.
export const releaseHeldSends = async (storage: DurableObjectStorage, deskFor: (surface: string) => Readonly<{ releaseHeld(): Promise<number | null> }>,
  failed: (surface: string) => void, dueKey: string): Promise<void> => {
  // Never throws: the schedule lane also runs the owner's reminders and loop runs. A surface whose desk can't be had, or whose
  // release fails, has its due sends closed as not done, so they neither go unseen nor wake the object again and again.
  for (const surface of heldSurfaces(storage.sql, Date.now())) {
    try { await deskFor(surface).releaseHeld(); } catch {
      failed(surface);
      storage.sql.exec("UPDATE ledger SET status = 'failed', decided_at = ? WHERE status = 'held' AND held_on = ? AND hold_until <= ?", Date.now(), surface, Date.now());
    }
  }
  const next = storage.sql.exec<{ at: number | null }>("SELECT MIN(hold_until) AS at FROM ledger WHERE status = 'held'").one().at;
  if (next === null) storage.kv.delete(dueKey); else storage.kv.put(dueKey, next);
};
