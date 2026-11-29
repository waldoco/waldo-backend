import { ClosedRunError, type RunEffectScope } from '../channels/run-effect-scope';

// ONE_LOOP: one brain run per owner. A run holds the lease while it works; every I/O it admits checks the lease first, so a
// fenced run stops at its next safe point (the dispatcher admits before each tool's I/O). An owner's message fences a wake:
// the owner run waits for the wake to let go, then runs. Mail and health facts never fence anything: they queue in the
// inbox and the next run reads them from its cursor. A lease whose holder died expires, and the next run takes it.

type Sql = Pick<SqlStorage, 'exec'>;
export type RunKind = 'owner' | 'wake';
export const RUN_LEASE_MS = 5 * 60_000;
// The loop breaker: runs started in the last hour per owner. Set high so it only catches a run re-waking itself; while it is
// tripped no run starts, and the delivery gate reads it (LoopBreakerPort) instead of keeping a counter of its own.
export const BREAKER_RUNS_PER_HOUR = 60;
const HOUR_MS = 3_600_000;

const SCHEMA = `CREATE TABLE IF NOT EXISTS loop_runs (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  run_id TEXT,
  kind TEXT CHECK (kind IS NULL OR kind IN ('owner','wake')),
  lease_until INTEGER,
  fence_requested INTEGER NOT NULL DEFAULT 0,
  inbox_cursor TEXT,
  last_run_at INTEGER
)`;

type Row = { run_id: string | null; kind: RunKind | null; lease_until: number | null; fence_requested: number; inbox_cursor: string | null; last_run_at: number | null };
export type Acquire = Readonly<{ ok: true; runId: string }> | Readonly<{ ok: false; held: RunKind | 'breaker'; fenced: boolean }>;

export const runLease = (sql: Sql, now: () => number) => {
  sql.exec(SCHEMA);
  sql.exec('INSERT OR IGNORE INTO loop_runs (slot) VALUES (1)');
  sql.exec('CREATE TABLE IF NOT EXISTS loop_run_starts (at INTEGER NOT NULL)');
  const tripped = (at: number): Readonly<{ until: number }> | null => {
    sql.exec('DELETE FROM loop_run_starts WHERE at <= ?', at - HOUR_MS);
    const window = sql.exec<{ n: number; first: number | null }>('SELECT COUNT(*) AS n, MIN(at) AS first FROM loop_run_starts WHERE at > ?', at - HOUR_MS).one();
    return window.n >= BREAKER_RUNS_PER_HOUR ? { until: window.first! + HOUR_MS } : null;
  };
  const row = (): Row => sql.exec<Row>('SELECT run_id, kind, lease_until, fence_requested, inbox_cursor, last_run_at FROM loop_runs WHERE slot = 1').one();
  const free = (current: Row) => current.run_id === null || (current.lease_until ?? 0) <= now();
  const holds = (runId: string) => { const current = row(); return current.run_id === runId && (current.lease_until ?? 0) > now() && current.fence_requested === 0; };

  const acquire = (kind: RunKind, runId: string): Acquire => {
    const current = row();
    if (free(current)) {
      if (tripped(now()) !== null) return { ok: false, held: 'breaker', fenced: false };
      sql.exec('INSERT INTO loop_run_starts (at) VALUES (?)', now());
      sql.exec('UPDATE loop_runs SET run_id = ?, kind = ?, lease_until = ?, fence_requested = 0 WHERE slot = 1', runId, kind, now() + RUN_LEASE_MS);
      return { ok: true, runId };
    }
    // The owner's own message fences a wake; anything else waits its turn.
    const fence = kind === 'owner' && current.kind === 'wake';
    if (fence) sql.exec('UPDATE loop_runs SET fence_requested = 1 WHERE slot = 1');
    return { ok: false, held: current.kind!, fenced: fence };
  };
  // An owner's message, from ingress: a wake that holds the lease stops at its next safe point. A free lease is left free.
  const fenceForOwner = (): boolean => {
    const current = row();
    if (current.kind !== 'wake' || free(current)) return false;
    sql.exec('UPDATE loop_runs SET fence_requested = 1 WHERE slot = 1');
    return true;
  };
  // Only the holder releases; the cursor moves only with a run that completed, so a fenced or crashed run's facts are read again.
  const release = (runId: string, cursor?: string | null) => {
    const current = row();
    if (current.run_id !== runId) return false;
    sql.exec(`UPDATE loop_runs SET run_id = NULL, kind = NULL, lease_until = NULL, fence_requested = 0, last_run_at = ?${cursor === undefined ? '' : ', inbox_cursor = ?'} WHERE slot = 1`,
      ...(cursor === undefined ? [now()] : [now(), cursor]));
    return true;
  };
  const renew = (runId: string) => {
    if (!holds(runId)) return false;
    sql.exec('UPDATE loop_runs SET lease_until = ? WHERE slot = 1', now() + RUN_LEASE_MS);
    return true;
  };
  // The scope a run's tools admit through: a fenced or lost lease closes it.
  const scope = (runId: string, deadline: number, controller = new AbortController(), commit: <T>(work: () => T) => T = work => work()): RunEffectScope => {
    const admit = () => {
      if (!holds(runId) || now() >= deadline) { controller.abort(); throw new ClosedRunError(); }
    };
    return { runId, attempt: runId, deadline, signal: controller.signal, admit, commit: work => commit(() => { admit(); return work(); }) };
  };
  return {
    acquire, fenceForOwner, tripped, release, renew, scope, holds,
    cursor: () => row().inbox_cursor,
    lastRunAt: () => row().last_run_at,
    state: () => row(),
  };
};
export type RunLease = ReturnType<typeof runLease>;
