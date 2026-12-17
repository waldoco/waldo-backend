import type { ReasoningEffort } from '@waldo/contracts';
import type { Scheduler } from '../scheduler/multiplexer';
import { mailWaitBook } from './mail-wait';
export { mailHeld } from './mail-wait';

// The brain's timed runs live in the owner object's one job table, `schedule`, as `loop_run` rows: the Scheduler
// owns when they are due, retries a run that throws, quarantines one that keeps failing, and re-arms the shared alarm. Brief,
// Check-in and Close are a baseline seeded each day; the model may move, skip or add to it, and every follow-up, defer and
// burst of new facts is a row too. Each row's id is its idempotency key.
// What a row is for (its note, who set it, whether it was skipped or done) is kept beside it in loop_timer_notes, which
// holds no due time: seeding again never re-arms a slot the model skipped or a run that already ran.

type Sql = Pick<SqlStorage, 'exec'>;
// The heartbeat's rhythm holds numbers only; the reason Waldo gave stays in that run's own end_run record.
export type Rhythm = Readonly<{ day_minutes: number; night_minutes: number }>;
export const DEFAULT_RHYTHM: Rhythm = { day_minutes: 120, night_minutes: 360 };
const RHYTHM = `CREATE TABLE IF NOT EXISTS loop_rhythm (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  day_minutes INTEGER NOT NULL,
  night_minutes INTEGER NOT NULL,
  set_at INTEGER NOT NULL
)`;
// The zone the baseline was last placed on (an IANA name), so a pass that finds the owner's zone changed moves the rows.
const SEEDED_ZONE = 'CREATE TABLE IF NOT EXISTS loop_seed_zone (slot INTEGER PRIMARY KEY CHECK (slot = 1), zone TEXT NOT NULL)';
export type LoopJobKind = 'baseline' | 'follow_up' | 'defer' | 'life_review' | 'facts';
export type LoopJobStatus = 'armed' | 'done' | 'skipped';
export type SetBy = 'baseline' | 'model' | 'owner';
export const BASELINE_SLOTS = ['brief', 'check_in', 'close'] as const;
export type BaselineSlot = (typeof BASELINE_SLOTS)[number];
export const FACTS_MERGE_MS = 2 * 60_000;
// After a run starts, new facts wait until this long after it, so a steady stream of mail is read together in one run instead
// of one run per mail; the first fact after a quiet spell still wakes in the merge window. Waldo sets its own (end_run timers
// op "facts_spacing"); this is where it starts.
export const DEFAULT_FACTS_SPACING_MINUTES = 15;
const FACTS_SPACING = 'CREATE TABLE IF NOT EXISTS loop_facts_spacing (slot INTEGER PRIMARY KEY CHECK (slot = 1), minutes INTEGER, last_run_at INTEGER)';
// The effort Waldo set for the runs it starts (end_run timers op "effort"), under STANDING_EFFORT, and the effort of the one run
// a timer it added starts, under that timer's id until the timer runs or is skipped. No row: the run asks for none of its own.
const RUN_EFFORT = "CREATE TABLE IF NOT EXISTS loop_run_effort (id TEXT PRIMARY KEY, level TEXT NOT NULL CHECK (level IN ('low','medium','high')))";
const STANDING_EFFORT = '*';
// What woke each waiting facts run: inbox appends only (other = 0), or anything else as well (an owner's answer, undo or edit,
// onboarding, a caller that does not say). Only the first may end unrun, once a run has read everything in the inbox.
const FACTS_WOKE = 'CREATE TABLE IF NOT EXISTS loop_facts_woke (id TEXT PRIMARY KEY, other INTEGER NOT NULL)';
export type FactsCause = 'inbox' | 'other';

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
type NewJob = Readonly<{ id: string; kind: LoopJobKind; due_at: number; note: string; set_by: SetBy; effort?: ReasoningEffort }>;
type Row = { id: string; kind: LoopJobKind; note: string; status: LoopJobStatus; set_by: SetBy; reason: string | null; due_at: number | null; attempts: number | null };
const SELECT = 'SELECT n.id, n.kind, n.note, n.status, n.set_by, n.reason, s.due_at, s.attempts FROM loop_timer_notes n';

export const loopJobs = (sql: Sql, scheduler: Pick<Scheduler, 'schedule' | 'cancel'>, now: () => number) => {
  sql.exec(NOTES);
  sql.exec(FACTS_SPACING);
  sql.exec(FACTS_WOKE);
  const woke = (id: string, cause: FactsCause) => {
    sql.exec('INSERT INTO loop_facts_woke (id, other) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET other = MAX(other, excluded.other)', id, cause === 'other' ? 1 : 0);
  };
  const wokeByInboxOnly = (id: string): boolean => sql.exec<{ other: number }>('SELECT other FROM loop_facts_woke WHERE id = ?', id).toArray()[0]?.other === 0;
  const spacing = () => sql.exec<{ minutes: number | null; last_run_at: number | null }>('SELECT minutes, last_run_at FROM loop_facts_spacing WHERE slot = 1').toArray()[0];
  const factsSpacing = (): number => spacing()?.minutes ?? DEFAULT_FACTS_SPACING_MINUTES;
  const setFactsSpacing = (minutes: number) => { sql.exec('INSERT INTO loop_facts_spacing (slot, minutes) VALUES (1, ?) ON CONFLICT (slot) DO UPDATE SET minutes = excluded.minutes', minutes); };
  // A run of the brain started now: the spacing for the facts behind it counts from here.
  const ran = (at: number) => { sql.exec('INSERT INTO loop_facts_spacing (slot, last_run_at) VALUES (1, ?) ON CONFLICT (slot) DO UPDATE SET last_run_at = excluded.last_run_at', at); };
  const mailWait = mailWaitBook(sql);
  sql.exec(RUN_EFFORT);
  const effortOf = (id: string): ReasoningEffort | null => sql.exec<{ level: ReasoningEffort }>('SELECT level FROM loop_run_effort WHERE id = ?', id).toArray()[0]?.level ?? null;
  const setEffortOf = (id: string, level: ReasoningEffort) => { sql.exec('INSERT INTO loop_run_effort (id, level) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET level = excluded.level', id, level); };
  const effort = () => effortOf(STANDING_EFFORT);
  const setEffort = (level: ReasoningEffort) => setEffortOf(STANDING_EFFORT, level);
  // The effort the run that fires these rows asks for: the highest any of them carries, else the standing one.
  const runEffort = (ids: readonly string[]): ReasoningEffort | null => {
    const own = ids.map(effortOf).filter((level): level is ReasoningEffort => level !== null);
    return own.length ? (['high', 'medium', 'low'] as const).find(level => own.includes(level))! : effort();
  };
  const dropEffort = (id: string) => { if (id !== STANDING_EFFORT) sql.exec('DELETE FROM loop_run_effort WHERE id = ?', id); };
  const get = (id: string): LoopJob | null => {
    const row = sql.exec<Row>(`${SELECT} LEFT JOIN schedule s ON s.id = n.id WHERE n.id = ?`, id).toArray()[0];
    return row ? { ...row, attempts: row.attempts ?? 0 } : null;
  };
  const place = async (id: string, at: number) => { await scheduler.schedule({ id, kind: 'loop_run', payloadRefs: { id }, occurrenceAt: at, dueAt: at }); };
  // A known id keeps whatever happened to it; only a new one is written and placed.
  const arm = async (job: NewJob): Promise<LoopJob> => {
    if (get(job.id) === null) {
      sql.exec("INSERT INTO loop_timer_notes (id, kind, note, set_by, status, created_at) VALUES (?,?,?,?, 'armed', ?)", job.id, job.kind, job.note, job.set_by, now());
      if (job.effort) setEffortOf(job.id, job.effort);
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
    dropEffort(id);
    await scheduler.cancel(id);
    return true;
  };
  // A run that could not go yet (the lease was held, the owner's message fenced it, quiet hours) is placed again; the
  // Scheduler's settle of the current firing leaves the newer row in place.
  const postpone = async (id: string, dueAt: number) => { if (get(id)?.status === 'armed') await place(id, dueAt); };
  const complete = (id: string, reason?: string) => {
    dropEffort(id);
    return sql.exec("UPDATE loop_timer_notes SET status = 'done', reason = COALESCE(?, reason) WHERE id = ? AND status = 'armed'", reason ?? null, id).rowsWritten > 0;
  };
  const upcoming = (limit = 20): readonly LoopJob[] =>
    sql.exec<Row>(`${SELECT} JOIN schedule s ON s.id = n.id WHERE n.status = 'armed' ORDER BY s.due_at LIMIT ?`, limit)
      .toArray().map(row => ({ ...row, attempts: row.attempts ?? 0 }));
  // New facts wake the brain once per burst. The first fact after a quiet spell places a run a merge window out; a fact soon
  // after a run waits until the spacing from that run's start has passed; every fact until the run starts joins it. A writer
  // whose fact the owner is waiting on (an answer, a decided card, the owner waking) names a window: it pulls the run forward
  // and is not held by the spacing. Nothing pushes a waiting run back. A waiting run whose row is not armed (running, paused by
  // an older release, or lost) is placed again.
  const factsArrived = async (windowMs?: number, cause: FactsCause = 'other'): Promise<LoopJob> => {
    const at = now(), last = spacing()?.last_run_at ?? null;
    const due = windowMs !== undefined ? at + windowMs : Math.max(at + FACTS_MERGE_MS, last === null ? 0 : last + factsSpacing() * 60_000);
    const waiting = sql.exec<{ id: string }>("SELECT id FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed' LIMIT 1").toArray()[0];
    if (waiting) {
      const row = sql.exec<{ status: string; due_at: number }>('SELECT status, due_at FROM schedule WHERE id = ?', waiting.id).toArray()[0];
      if (!row || row.status !== 'armed' || row.due_at > due) await place(waiting.id, due);
      woke(waiting.id, cause);
      return get(waiting.id)!;
    }
    sql.exec("DELETE FROM loop_facts_woke WHERE id NOT IN (SELECT id FROM loop_timer_notes WHERE status = 'armed')");
    const armed = await arm({ id: `facts:${at}`, kind: 'facts', due_at: due, note: 'New facts arrived since the last run. Read them and decide.', set_by: 'baseline' });
    woke(armed.id, cause);
    return armed;
  };
  // Every armed row whose time has come, oldest first: the run that starts now reads them all.
  const dueBy = (at: number): readonly LoopJob[] =>
    sql.exec<Row>(`${SELECT} JOIN schedule s ON s.id = n.id WHERE n.status = 'armed' AND s.due_at <= ? ORDER BY s.due_at, n.id`, at)
      .toArray().map(row => ({ ...row, attempts: row.attempts ?? 0 }));
  const armedWith = (prefix: string): readonly string[] =>
    sql.exec<{ id: string }>("SELECT id FROM loop_timer_notes WHERE status = 'armed' AND substr(id, 1, ?) = ?", prefix.length, prefix).toArray().map(row => row.id);
  // The heartbeat's rhythm, as Waldo last set it (end_run's rhythm op), or the default.
  sql.exec(RHYTHM);
  const rhythm = (): Rhythm => sql.exec<Rhythm>('SELECT day_minutes, night_minutes FROM loop_rhythm WHERE slot = 1').toArray()[0] ?? DEFAULT_RHYTHM;
  const setRhythm = (next: Rhythm) => {
    sql.exec('INSERT INTO loop_rhythm (slot, day_minutes, night_minutes, set_at) VALUES (1, ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET day_minutes = excluded.day_minutes, night_minutes = excluded.night_minutes, set_at = excluded.set_at',
      next.day_minutes, next.night_minutes, now());
  };
  sql.exec(SEEDED_ZONE);
  const seededZone = (): string | null => sql.exec<{ zone: string }>('SELECT zone FROM loop_seed_zone WHERE slot = 1').toArray()[0]?.zone ?? null;
  const setSeededZone = (zone: string) => { sql.exec('INSERT INTO loop_seed_zone (slot, zone) VALUES (1, ?) ON CONFLICT (slot) DO UPDATE SET zone = excluded.zone', zone); };
  return { arm, get, move, skip, postpone, complete, upcoming, dueBy, factsArrived, wokeByInboxOnly, armedWith, rhythm, setRhythm, factsSpacing, setFactsSpacing, mailWait: mailWait.get, setMailWait: (rule: Parameters<typeof mailWait.set>[0]) => mailWait.set(rule, now()), effort, setEffort, runEffort, ran, seededZone, setSeededZone };
};
export type LoopJobs = ReturnType<typeof loopJobs>;

// The owner's local wall clock for a day: the baseline's times are wall-clock minutes in the owner's zone.
export type BaselineTimes = Readonly<Record<BaselineSlot, number>>;
export const DEFAULT_BASELINE: BaselineTimes = { brief: 7 * 60 + 30, check_in: 13 * 60, close: 21 * 60 };
const BASELINE_NOTES: Readonly<Record<BaselineSlot, string>> = {
  brief: 'The Brief, at its usual time: set them up for the day ahead, with what you have already handled. If today\'s Brief already went when they woke, say only what has changed since. Check up on last night in a line: how they slept against what was planned (bedtime and wake on the calendar, the phone\'s sleep plan, or what they said), and record it with record_check_up.',
  check_in: 'The Check-in, midday: see how the day is going against what it asks of them, and get the rest of it and tomorrow ready.',
  close: 'The Close, at the end of the day: close what is done, carry what is not, and line up tomorrow.',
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

// An open loop's due time is a fact that wakes a run: one row per loop and due, `loop_due:<loop>@<due>`, whose note is the fact
// the run reads. Re-dating arms the new key and skips the old; a loop closed or dropped has its wake skipped. Reconciled on
// every seed pass and whenever the loop book changes, so existing loops are seeded once and a replay writes nothing new. A
// due already passed by more than the seeding grace is not armed, by the same rule as the baseline. A date-only due wakes
// at the day's Brief time.
export const LOOP_DUE_PREFIX = 'loop_due:';
export type DueLoop = Readonly<{ id: string; title: string; due: string | null }>;
export const loopDueId = (loop: Readonly<{ id: string; due: string }>) => `${LOOP_DUE_PREFIX}${loop.id}@${loop.due}`;
const dueAt = (due: string, zone: string, dayStart: number): number | null => {
  const at = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?/.exec(due);
  return at ? zonedMinute(at[1]!, at[2] === undefined ? dayStart : Number(at[2]) * 60 + Number(at[3]), zone) : null;
};
export const syncLoopDueWakes = async (jobs: LoopJobs, open: readonly DueLoop[], at: number, zone: string, times: BaselineTimes = DEFAULT_BASELINE): Promise<void> => {
  const wanted = new Set<string>();
  for (const loop of open) {
    if (loop.due === null) continue;
    const id = loopDueId({ id: loop.id, due: loop.due }), due = dueAt(loop.due, zone, times.brief);
    if (due === null) continue;
    wanted.add(id);
    if (due > at - SEED_GRACE_MS) await jobs.arm({ id, kind: 'follow_up', due_at: Math.max(due, at), note: `Open loop ${loop.id} is due now (due ${loop.due}): "${loop.title}". Decide whether to speak, act, defer or leave it.`, set_by: 'baseline' });
  }
  for (const id of jobs.armedWith(LOOP_DUE_PREFIX)) if (!wanted.has(id)) await jobs.skip(id, 'the loop was closed or re-dated', 'baseline');
};

// The owner's zone changed (they travelled, or the phone confirmed it): each baseline row not yet run keeps its day and its
// wall-clock minute, now in the new zone, so the Brief stays at 07:30 where the owner is. A row Waldo placed itself is left. A
// slot already past in the new zone by more than the seeding grace is skipped, as seeding would not arm it; one within the
// grace runs now. Rows keep their day ids, so seeding on the new zone finds them and arms no second Brief.
const minuteIn = (at: number, zone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
    .formatToParts(at).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return parts.hour! * 60 + parts.minute!;
};
export const rezoneBaseline = async (jobs: LoopJobs, at: number, from: string, to: string): Promise<void> => {
  for (const id of jobs.armedWith('baseline:')) {
    const job = jobs.get(id), day = /^baseline:[a-z_]+:(\d{4}-\d{2}-\d{2})$/.exec(id)?.[1];
    if (!job || !day || job.set_by === 'model' || job.due_at === null) continue;
    const due = zonedMinute(day, minuteIn(job.due_at, from), to);
    if (due > at - SEED_GRACE_MS) await jobs.move(id, Math.max(due, at), job.set_by);
    else await jobs.skip(id, 'the owner\'s zone changed and this slot has passed there', 'baseline');
  }
};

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

// The owner's own time for a baseline slot (their Brief, Check-in or Close time from the app, the console or chat). Today's
// row moves to it unless it already ran or is running; a time already past runs today's now when it was still to come. Set for
// every day, tomorrow's seeded row moves too, and later days seed at it. The owner's time wins over a slot the model skipped.
export type OwnerTimeToday = 'planned' | 'now' | 'sent' | 'busy' | 'passed';
export const ownerBaselineTime = async (jobs: LoopJobs, slot: BaselineSlot, minute: number, at: number, zone: string, everyDay: boolean): Promise<OwnerTimeToday> => {
  const today = localDay(at, zone);
  if (everyDay) {
    const tomorrow = localDay(zonedMinute(today, 36 * 60, zone), zone), next = `baseline:${slot}:${tomorrow}`;
    if (jobs.get(next) !== null) await jobs.move(next, zonedMinute(tomorrow, minute, zone), 'owner');
  }
  const id = `baseline:${slot}:${today}`, row = jobs.get(id), due = zonedMinute(today, minute, zone);
  if (row?.status === 'done') return 'sent';
  if (row?.status === 'armed' && row.due_at !== null && row.due_at <= at) return 'busy';
  if (due > at) {
    if (row === null) await jobs.arm({ id, kind: 'baseline', due_at: due, note: BASELINE_NOTES[slot], set_by: 'owner' });
    else await jobs.move(id, due, 'owner');
    return 'planned';
  }
  if (row?.status === 'armed') { await jobs.move(id, at, 'owner'); return 'now'; }
  return 'passed';
};

// The heartbeat: Waldo looks in on the owner's day at a rhythm it sets itself, between the fixed runs and the facts that wake
// it. One beat is armed at a time (`beat:` rows of the baseline kind). Any run that finishes moves the armed beat out by the
// rhythm from then, so a day full of runs makes few beats; a beat Waldo placed itself (timers move) stays where it put it. The
// owner's day is the Brief to the Close; outside it the night rhythm applies. Seeded on every pass, so a beat is always armed.
export const BEAT_PREFIX = 'beat:';
export const BEAT_NOTE = 'Heartbeat: your own look in on the owner\'s day between the fixed runs, so nothing they need waits for them to ask. Keep the rhythm to what the person needs: slow it down when nothing needs them, quicken it on a day that does (timers op "rhythm").';
const localMinute = (at: number, zone: string) => {
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).split(':').map(Number);
  return hour! * 60 + minute!;
};
export const nextBeatAt = (at: number, zone: string, rhythm: Rhythm, times: BaselineTimes = DEFAULT_BASELINE): number => {
  const minute = localMinute(at, zone);
  return at + (minute >= times.brief && minute < times.close ? rhythm.day_minutes : rhythm.night_minutes) * 60_000;
};
export const placeBeat = async (jobs: LoopJobs, at: number, zone: string, times?: BaselineTimes, onlyIfNone = false): Promise<void> => {
  const armed = jobs.armedWith(BEAT_PREFIX).map(id => jobs.get(id)!);
  if (armed.length && (onlyIfNone || armed.some(beat => beat.set_by === 'model'))) return;
  const due = nextBeatAt(at, zone, jobs.rhythm(), times);
  if (armed.length) { await jobs.move(armed[0]!.id, due, 'baseline'); return; }
  await jobs.arm({ id: `${BEAT_PREFIX}${at}`, kind: 'baseline', due_at: due, note: BEAT_NOTE, set_by: 'baseline' });
};
