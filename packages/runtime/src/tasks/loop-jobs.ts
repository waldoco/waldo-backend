import type { Scheduler } from '../scheduler/multiplexer';

// ONE_LOOP: the brain's timed runs live in the owner object's one job table, `schedule`, as `loop_run` rows: the Scheduler
// owns when they are due, retries a run that throws, quarantines one that keeps failing, and re-arms the shared alarm. Brief,
// Check-in and Close are a baseline seeded each day; the model may move, skip or add to it, and every follow-up, defer and
// burst of new facts is a row too. Each row's id is its idempotency key.
// What a row is for (its note, who set it, whether it was skipped or done) is kept beside it in loop_timer_notes, which
// holds no due time: seeding again never re-arms a slot the model skipped or a run that already ran.

type Sql = Pick<SqlStorage, 'exec'>;
export type LoopJobKind = 'baseline' | 'follow_up' | 'defer' | 'life_review' | 'facts';
export type LoopJobStatus = 'armed' | 'done' | 'skipped';
export type SetBy = 'baseline' | 'model' | 'owner';
export const BASELINE_SLOTS = ['brief', 'check_in', 'close'] as const;
export type BaselineSlot = (typeof BASELINE_SLOTS)[number];
export const FACTS_MERGE_MS = 2 * 60_000;

const NOTES = `CREATE TABLE IF NOT EXISTS loop_timer_notes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('baseline','follow_up','defer','life_review','facts')),
  note TEXT NOT NULL,
  set_by TEXT NOT NULL CHECK (set_by IN ('baseline','model','owner')),
  status TEXT NOT NULL CHECK (status IN ('armed','done','skipped')),
  reason TEXT,
  created_at INTEGER NOT NULL
)`;

export type LoopJob = Readonly<{ id: string; kind: LoopJobKind; due_at: number | null; note: string; status: LoopJobStatus; set_by: SetBy; attempts: number; reason: string | null }>;
type NewJob = Readonly<{ id: string; kind: LoopJobKind; due_at: number; note: string; set_by: SetBy }>;
type Row = { id: string; kind: LoopJobKind; note: string; status: LoopJobStatus; set_by: SetBy; reason: string | null; due_at: number | null; attempts: number | null };
const SELECT = 'SELECT n.id, n.kind, n.note, n.status, n.set_by, n.reason, s.due_at, s.attempts FROM loop_timer_notes n';

export const loopJobs = (sql: Sql, scheduler: Pick<Scheduler, 'schedule' | 'cancel'>, now: () => number) => {
  sql.exec(NOTES);
  const get = (id: string): LoopJob | null => {
    const row = sql.exec<Row>(`${SELECT} LEFT JOIN schedule s ON s.id = n.id WHERE n.id = ?`, id).toArray()[0];
    return row ? { ...row, attempts: row.attempts ?? 0 } : null;
  };
  const place = async (id: string, at: number) => { await scheduler.schedule({ id, kind: 'loop_run', payloadRefs: { id }, occurrenceAt: at, dueAt: at }); };
  // A known id keeps whatever happened to it; only a new one is written and placed.
  const arm = async (job: NewJob): Promise<LoopJob> => {
    if (get(job.id) === null) {
      sql.exec("INSERT INTO loop_timer_notes (id, kind, note, set_by, status, created_at) VALUES (?,?,?,?, 'armed', ?)", job.id, job.kind, job.note, job.set_by, now());
      await place(job.id, job.due_at);
    }
    return get(job.id)!;
  };
  // Move and skip apply to a row not yet run; a row already done stays done, so a late model call changes nothing.
  const move = async (id: string, dueAt: number, by: SetBy): Promise<boolean> => {
    const job = get(id);
    if (job === null || job.status === 'done') return false;
    sql.exec("UPDATE loop_timer_notes SET status = 'armed', set_by = ?, reason = NULL WHERE id = ?", by, id);
    await place(id, dueAt);
    return true;
  };
  const skip = async (id: string, reason: string, by: SetBy): Promise<boolean> => {
    if (get(id)?.status !== 'armed') return false;
    sql.exec("UPDATE loop_timer_notes SET status = 'skipped', set_by = ?, reason = ? WHERE id = ?", by, reason, id);
    await scheduler.cancel(id);
    return true;
  };
  // A run that could not go yet (the lease was held, the owner's message fenced it, quiet hours) is placed again; the
  // Scheduler's settle of the current firing leaves the newer row in place.
  const postpone = async (id: string, dueAt: number) => { if (get(id)?.status === 'armed') await place(id, dueAt); };
  const complete = (id: string, reason?: string) =>
    sql.exec("UPDATE loop_timer_notes SET status = 'done', reason = COALESCE(?, reason) WHERE id = ? AND status = 'armed'", reason ?? null, id).rowsWritten > 0;
  const upcoming = (limit = 20): readonly LoopJob[] =>
    sql.exec<Row>(`${SELECT} JOIN schedule s ON s.id = n.id WHERE n.status = 'armed' ORDER BY s.due_at LIMIT ?`, limit)
      .toArray().map(row => ({ ...row, attempts: row.attempts ?? 0 }));
  // New facts wake the brain once per burst: the first fact places a run a merge window out, and every fact until it runs
  // joins it.
  const factsArrived = async (windowMs = FACTS_MERGE_MS): Promise<LoopJob> => {
    const waiting = sql.exec<{ id: string }>("SELECT id FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed' LIMIT 1").toArray()[0];
    if (waiting) return get(waiting.id)!;
    const at = now();
    return arm({ id: `facts:${at}`, kind: 'facts', due_at: at + windowMs, note: 'New facts arrived since the last run. Read them and decide.', set_by: 'baseline' });
  };
  return { arm, get, move, skip, postpone, complete, upcoming, factsArrived };
};
export type LoopJobs = ReturnType<typeof loopJobs>;

// The owner's local wall clock for a day: the baseline's times are wall-clock minutes in the owner's zone.
export type BaselineTimes = Readonly<Record<BaselineSlot, number>>;
export const DEFAULT_BASELINE: BaselineTimes = { brief: 7 * 60 + 30, check_in: 13 * 60, close: 21 * 60 };
const BASELINE_NOTES: Readonly<Record<BaselineSlot, string>> = {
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
export const seedBaseline = async (jobs: LoopJobs, at: number, zone: string, times: BaselineTimes = DEFAULT_BASELINE): Promise<void> => {
  const today = localDay(at, zone);
  const tomorrow = localDay(zonedMinute(today, 36 * 60, zone), zone);
  for (const day of [today, tomorrow]) for (const slot of BASELINE_SLOTS) {
    const due = zonedMinute(day, times[slot], zone);
    if (due > at - SEED_GRACE_MS) await jobs.arm({ id: `baseline:${slot}:${day}`, kind: 'baseline', due_at: due, note: BASELINE_NOTES[slot], set_by: 'baseline' });
  }
};
