// ONE_LOOP: the owner object's one book of timed runs. Brief, Check-in and Close are a baseline the brain seeds each day;
// the model may move, skip or add to it, and every follow-up or "tell them at 18:00" it sets is a row here too. Each row's id
// is its idempotency key, so seeding twice or a model setting the same follow-up twice is one row. A claimed row carries a
// lease: a pass that dies leaves it to be claimed again after the lease, so every job must be safe to run twice (a run reads
// facts and the told-today record before it speaks, and the outbox dedupes on the run's key).
// The book's next due time is written to LOOP_JOBS_DUE_KEY, the owner alarm's shared slot (scheduler/alarm-slot.ts).

type Sql = Pick<SqlStorage, 'exec'>;
export type LoopJobKind = 'baseline' | 'follow_up' | 'defer' | 'life_review' | 'facts';
export type LoopJobStatus = 'armed' | 'running' | 'done' | 'skipped';
export type SetBy = 'baseline' | 'model' | 'owner';
export const BASELINE_SLOTS = ['brief', 'check_in', 'close'] as const;
export type BaselineSlot = (typeof BASELINE_SLOTS)[number];
export const JOB_LEASE_MS = 10 * 60_000;
export const FACTS_MERGE_MS = 2 * 60_000;
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
const MAX_ATTEMPTS = 5;

const SCHEMA = `CREATE TABLE IF NOT EXISTS loop_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('baseline','follow_up','defer','life_review','facts')),
  due_at INTEGER NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('armed','running','done','skipped')),
  set_by TEXT NOT NULL CHECK (set_by IN ('baseline','model','owner')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  reason TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
)`;

export type LoopJob = Readonly<{ id: string; kind: LoopJobKind; due_at: number; note: string; status: LoopJobStatus; set_by: SetBy; attempts: number; reason: string | null }>;
type NewJob = Readonly<{ id: string; kind: LoopJobKind; due_at: number; note: string; set_by: SetBy }>;

export const loopJobs = (sql: Sql, now: () => number) => {
  sql.exec(SCHEMA);
  const get = (id: string) => sql.exec<LoopJob>('SELECT id, kind, due_at, note, status, set_by, attempts, reason FROM loop_jobs WHERE id = ?', id).toArray()[0] ?? null;
  const arm = (job: NewJob): LoopJob => {
    sql.exec("INSERT OR IGNORE INTO loop_jobs (id, kind, due_at, note, status, set_by, created_at) VALUES (?,?,?,?, 'armed', ?, ?)", job.id, job.kind, job.due_at, job.note, job.set_by, now());
    return get(job.id)!;
  };
  // Move and skip apply to a row not yet run; a row already done stays done, so a late model call changes nothing.
  const move = (id: string, dueAt: number, by: SetBy) =>
    sql.exec("UPDATE loop_jobs SET due_at = ?, set_by = ?, status = 'armed', attempts = 0, lease_until = NULL WHERE id = ? AND status IN ('armed','skipped')", dueAt, by, id).rowsWritten > 0;
  const skip = (id: string, reason: string, by: SetBy) =>
    sql.exec("UPDATE loop_jobs SET status = 'skipped', reason = ?, set_by = ?, settled_at = ? WHERE id = ? AND status = 'armed'", reason, by, now(), id).rowsWritten > 0;
  // Claims every row due now, and every running row whose lease ran out (its pass died): each comes back with a fresh lease.
  const claimDue = (limit = 8): readonly LoopJob[] => {
    const at = now();
    const rows = sql.exec<{ id: string }>("SELECT id FROM loop_jobs WHERE (status = 'armed' AND due_at <= ?) OR (status = 'running' AND lease_until <= ?) ORDER BY due_at LIMIT ?", at, at, limit).toArray();
    for (const { id } of rows) sql.exec("UPDATE loop_jobs SET status = 'running', attempts = attempts + 1, lease_until = ? WHERE id = ?", at + JOB_LEASE_MS, id);
    return rows.map(({ id }) => get(id)!);
  };
  // A claimed row that could not run yet (the lease was held, or the owner's message fenced it) goes back without spending an attempt.
  const postpone = (id: string, dueAt: number) =>
    sql.exec("UPDATE loop_jobs SET status = 'armed', due_at = ?, attempts = MAX(attempts - 1, 0), lease_until = NULL WHERE id = ? AND status = 'running'", dueAt, id).rowsWritten > 0;
  const complete = (id: string, reason?: string) =>
    sql.exec("UPDATE loop_jobs SET status = 'done', lease_until = NULL, settled_at = ?, reason = COALESCE(?, reason) WHERE id = ? AND status = 'running'", now(), reason ?? null, id).rowsWritten > 0;
  // A failed run goes back with a backoff; after MAX_ATTEMPTS it settles as skipped with the reason, never retried forever.
  const fail = (id: string, reason: string) => {
    const job = get(id);
    if (job === null || job.status !== 'running') return;
    if (job.attempts >= MAX_ATTEMPTS) { sql.exec("UPDATE loop_jobs SET status = 'skipped', reason = ?, lease_until = NULL, settled_at = ? WHERE id = ?", `gave up: ${reason}`, now(), id); return; }
    sql.exec("UPDATE loop_jobs SET status = 'armed', due_at = ?, lease_until = NULL, reason = ? WHERE id = ?", now() + RETRY_MS[Math.min(job.attempts - 1, RETRY_MS.length - 1)]!, reason, id);
  };
  const nextDue = (): number | null => {
    const row = sql.exec<{ next: number | null }>("SELECT MIN(CASE WHEN status = 'armed' THEN due_at ELSE lease_until END) AS next FROM loop_jobs WHERE status IN ('armed','running')").one();
    return row.next;
  };
  const upcoming = (limit = 20): readonly LoopJob[] =>
    sql.exec<LoopJob>("SELECT id, kind, due_at, note, status, set_by, attempts, reason FROM loop_jobs WHERE status IN ('armed','running') ORDER BY due_at LIMIT ?", limit).toArray();
  // New facts wake the brain once per burst: the first fact arms a run a merge window out, and every fact until it runs joins it.
  const factsArrived = (windowMs = FACTS_MERGE_MS): LoopJob => {
    const waiting = sql.exec<{ id: string }>("SELECT id FROM loop_jobs WHERE kind = 'facts' AND status = 'armed' LIMIT 1").toArray()[0];
    if (waiting) return get(waiting.id)!;
    const at = now();
    return arm({ id: `facts:${at}`, kind: 'facts', due_at: at + windowMs, note: 'New facts arrived since the last run. Read them and decide.', set_by: 'baseline' });
  };
  return { arm, get, move, skip, claimDue, postpone, factsArrived, complete, fail, nextDue, upcoming };
};
export type LoopJobs = ReturnType<typeof loopJobs>;

// The owner's local wall clock for a day: the baseline's times are wall-clock minutes in the owner's zone.
export type BaselineTimes = Readonly<Record<BaselineSlot, number>>;
export const DEFAULT_BASELINE: BaselineTimes = { brief: 7 * 60 + 30, check_in: 13 * 60, close: 21 * 60 };
const NOTES: Readonly<Record<BaselineSlot, string>> = {
  brief: 'Baseline Brief: the start of the owner\'s day. Decide what, if anything, to say.',
  check_in: 'Baseline Check-in: midday. Decide whether anything is worth raising.',
  close: 'Baseline Close: the end of the day. Decide whether to close anything out.',
};

// Epoch ms of a wall-clock minute on a local calendar day in a zone, found by correcting the zone's offset at that moment.
export const zonedMinute = (day: string, minute: number, zone: string): number => {
  const guess = Date.parse(`${day}T00:00:00Z`) + minute * 60_000;
  const offsetAt = (at: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - at;
  };
  const first = guess - offsetAt(guess);
  return guess - offsetAt(first);
};
export const localDay = (at: number, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

// Seeds today's and tomorrow's baseline. Seeding is idempotent per day and slot, so a slot the model moved or skipped stays so.
// A slot passed less than SEED_GRACE_MS ago is still armed: an owner object first woken just after 07:30 still runs the Brief.
export const SEED_GRACE_MS = 60 * 60_000;
export const seedBaseline = (jobs: LoopJobs, at: number, zone: string, times: BaselineTimes = DEFAULT_BASELINE): void => {
  const today = localDay(at, zone);
  const tomorrow = localDay(zonedMinute(today, 36 * 60, zone), zone);
  for (const day of [today, tomorrow]) for (const slot of BASELINE_SLOTS) {
    const due = zonedMinute(day, times[slot], zone);
    if (due > at - SEED_GRACE_MS) jobs.arm({ id: `baseline:${slot}:${day}`, kind: 'baseline', due_at: due, note: NOTES[slot], set_by: 'baseline' });
  }
};
