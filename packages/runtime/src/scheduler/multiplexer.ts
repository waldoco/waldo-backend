import {
  nextWakeBound,
  scheduleEntrySchema,
  scheduleKindCanQuarantine,
  scheduleKindPriority,
  type ScheduleEntry,
  type ScheduleKind,
  type SchedulePayloadRefs,
  nextCronOccurrence,
  parseCronExpression,
  type ScheduleRecurrence,
} from '@waldo/contracts';
import type { Deps } from '../seams/deps';
import { FINAL_OUTBOX_KEY, standingOrderFinalId, type FinalRecord } from '../channels/telegram-final-outbox';
import { rearmSharedAlarm } from './alarm-slot';

const MAX_MISSED_CHAIN = 64;
// Minimum spacing for an immediate re-arm (next row already due). Live turns are unaffected
// (due work still fires within DUE_LOOKAHEAD_MS); the pacing lets a long missed-run drain
// yield the isolate between deliveries instead of starving sibling work back-to-back.

const DUE_LOOKAHEAD_MS = 1_000;
const MAX_DUE_PER_ALARM = 8;
const PRODUCT_RETRY_DELAY_MS = 30_000;
const DURABILITY_RETRY_CAP_MS = 15 * 60_000;
export const QUARANTINE_AFTER_ATTEMPTS = 3;
const QUARANTINE_MS = 24 * 60 * 60_000;
// One line per pause, back-off and resume: the kind, the attempts so far, when it runs next and the error's class. No ids,
// no payload, no message text.
const logSchedule = (hop: 'schedule_retry' | 'schedule_quarantine' | 'schedule_resume', kind: ScheduleKind, detail: string, attempts: number, until: number) =>
  console.log(JSON.stringify({ hop, ok: hop === 'schedule_resume', code: kind, detail, attempts, until: new Date(until).toISOString() }));
// A loop run is the brain waking: it is never paused for a day. It retries with doubling waits up to this cap, and a new fact or
// the model's own timer can place it sooner (loop-jobs.ts).
const LOOP_RUN_RETRY_CAP_MS = 30 * 60_000;
export const MODEL_PROBE_MS = 15 * 60_000;
// A paused row whose pause has ended. rearm() wakes for it. hasDue() counts it as due work and reapQuarantine() returns it to
// armed, and both read this one condition: a row one counts and the other skips would wake the alarm every 250 ms.
const PAUSE_ENDED = "status = 'quarantined' AND quarantined_until IS NOT NULL AND quarantined_until <= ?";

type ScheduleSqlRow = {
  id: string;
  kind: string;
  occurrence_at: number;
  due_at: number;
  recurrence_json: string | null;
  payload_json: string;
  status: string;
  attempts: number;
  last_fired_at: number | null;
  quarantined_until: number | null;
  created_at: number;
  updated_at: number;
};

export type ScheduleInput = {
  id: string;
  kind: ScheduleKind;
  occurrenceAt: number;
  dueAt: number;
  payloadRefs: SchedulePayloadRefs;
  recurrence?: ScheduleRecurrence | null;
};

// Thrown by read(id) for a row this Worker cannot parse, so a caller can tell it apart from a passing fault.
export class UnreadableScheduleRowError extends Error {
  constructor() { super('schedule row unreadable'); this.name = 'UnreadableScheduleRowError'; }
}

// One id's row as this Worker reads it. `unreadable` is a row this Worker cannot parse, such as one a newer Worker wrote.
export type ScheduleLookup = Readonly<{ state: 'absent' } | { state: 'entry'; entry: ScheduleEntry } | { state: 'unreadable' }>;

// 'waiting_on_model': no model could answer. The row waits and probes again on MODEL_PROBE_MS, and the run never counts
// toward quarantine. Only an executor that decides its own staleness returns it; any other failure throws.
export type ScheduleExecutor = (entry: ScheduleEntry) => Promise<void | 'delivery_pending' | 'waiting_on_model'>;
export type ScheduleExecutors = Partial<Record<ScheduleKind, ScheduleExecutor>>;

export class Scheduler {
  constructor(
    private readonly sql: SqlStorage,
    private readonly storage: DurableObjectStorage,
    private readonly deps: Deps,
  ) {}

  async schedule(input: ScheduleInput): Promise<ScheduleEntry> {
    const at = this.deps.now();
    const parsed = scheduleEntrySchema.parse({
      id: input.id,
      kind: input.kind,
      occurrence_at: input.occurrenceAt,
      due_at: input.dueAt,
      recurrence: input.recurrence ?? null,
      payload_refs: input.payloadRefs,
      status: 'armed',
      attempts: 0,
      last_fired_at: null,
      quarantined_until: null,
      created_at: at,
      updated_at: at,
    });
    // Codex #229 hold: a cron expression must fail BEFORE anything is armed. The charset screen
    // in the schema only bounds characters; parsing happened first at post-fire reschedule, so
    // an invalid recurrence fired once (an effect) and then threw. Validate at schedule time:
    // parse + prove at least one occurrence inside the scan bound, before the row exists.
    if (parsed.recurrence?.type === 'cron') {
      const cron = parseCronExpression(parsed.recurrence.expression);
      if (cron === null) throw new Error(`invalid cron recurrence: ${parsed.recurrence.expression}`);
      if (nextCronOccurrence(cron, parsed.recurrence.timezone, at) === null) {
        throw new Error(`cron recurrence has no occurrence within scan bound: ${parsed.recurrence.expression}`);
      }
    }
    // updated_at is the token complete() settles by. Re-arming a row must always move it, even within the millisecond the
    // dispatch stamped it with, or the settle of the run that re-armed it deletes the new row.
    this.sql.exec(
      `INSERT INTO schedule
         (id, kind, occurrence_at, due_at, recurrence_json, payload_json, status, attempts,
          last_fired_at, quarantined_until, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'armed', 0, NULL, NULL, ?, ?)
       ON CONFLICT(id)
         DO UPDATE SET
           kind = excluded.kind,
           occurrence_at = excluded.occurrence_at,
           due_at = excluded.due_at,
           recurrence_json = excluded.recurrence_json,
           payload_json = excluded.payload_json,
           status = 'armed',
           attempts = 0,
           last_fired_at = NULL,
           quarantined_until = NULL,
           updated_at = MAX(excluded.updated_at, schedule.updated_at + 1)`,
      parsed.id,
      parsed.kind,
      parsed.occurrence_at,
      parsed.due_at,
      parsed.recurrence === null ? null : JSON.stringify(parsed.recurrence),
      JSON.stringify(parsed.payload_refs),
      parsed.created_at,
      parsed.updated_at,
    );
    await this.rearm();
    const scheduled = this.read(parsed.id);
    if (scheduled === null) throw new Error(`schedule: no schedule ${parsed.id}`);
    return scheduled;
  }

  // Moves an armed entry's next run earlier, to `at`, and nothing else: its last run, retry count and quarantine stay
  // as the scheduler set them, so an outside wake never resets a retry or lifts a quarantine. A retrying entry keeps its
  // backoff. Returns whether the entry moved.
  async pullForward(id: string, at: number): Promise<boolean> {
    const moved = this.sql.exec(
      `UPDATE schedule SET occurrence_at = ?, due_at = ?, updated_at = ?
        WHERE id = ? AND status = 'armed' AND attempts = 0 AND due_at > ?`,
      at, at, this.deps.now(), id, at,
    ).rowsWritten > 0;
    if (moved) await this.rearm();
    return moved;
  }

  // Moves an armed entry with no retry pending to `at`, earlier or later; nothing else about it changes. It does not re-arm:
  // an alarm pass that re-armed to hold its schedule keeps that hold. Returns whether it moved.
  retime(id: string, at: number): boolean {
    return this.sql.exec(
      `UPDATE schedule SET occurrence_at = ?, due_at = ?, updated_at = MAX(?, updated_at + 1)
        WHERE id = ? AND status = 'armed' AND attempts = 0 AND due_at != ?`,
      at, at, this.deps.now(), id, at,
    ).rowsWritten > 0;
  }

  // The owner lifts a pause: the row runs now, with a fresh count. Only a paused row moves.
  async resume(id: string): Promise<boolean> {
    const now = this.deps.now();
    const resumed = this.sql.exec(
      `UPDATE schedule SET status = 'armed', quarantined_until = NULL, attempts = 0, due_at = MAX(occurrence_at, ?), updated_at = MAX(?, updated_at + 1)
        WHERE id = ? AND status = 'quarantined'`,
      now, now, id,
    ).rowsWritten > 0;
    if (resumed) await this.rearm();
    return resumed;
  }

  async cancel(id: string): Promise<void> {
    this.sql.exec('DELETE FROM schedule WHERE id = ?', id);
    await this.rearm();
  }

  async cancelKind(kind: ScheduleKind): Promise<number> {
    const count = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM schedule WHERE kind = ?', kind).toArray()[0]!.count;
    this.sql.exec('DELETE FROM schedule WHERE kind = ?', kind);
    await this.rearm();
    return count;
  }

  read(id: string): ScheduleEntry | null {
    const row = this.sql
      .exec<ScheduleSqlRow>('SELECT * FROM schedule WHERE id = ?', id)
      .toArray()[0];
    if (!row) return null;
    const [entry] = readable([row]).entries;
    if (!entry) throw new UnreadableScheduleRowError();
    return entry;
  }

  // For callers that arm or cancel a fixed id at start-up. They treat an unreadable row as present and leave it as it is,
  // so one reshaped row neither fails the runtime's start nor is overwritten before the Worker that wrote it returns.
  lookup(id: string): ScheduleLookup {
    const row = this.sql.exec<ScheduleSqlRow>('SELECT * FROM schedule WHERE id = ?', id).toArray()[0];
    if (!row) return { state: 'absent' };
    const [entry] = readable([row]).entries;
    if (entry) return { state: 'entry', entry };
    console.log(JSON.stringify({ hop: 'schedule_row_invalid', ok: false, code: 'lookup', count: 1 }));
    return { state: 'unreadable' };
  }

  async cancelReadable(id: string): Promise<void> {
    if (this.lookup(id).state === 'entry') await this.cancel(id);
  }

  hasDue(): boolean {
    const now = this.deps.now();
    return this.dueEntries(now).entries.length > 0
      || readable(this.sql.exec<ScheduleSqlRow>(`SELECT * FROM schedule WHERE ${PAUSE_ENDED}`, now).toArray()).entries.length > 0;
  }

  // canStart: asked before each entry; false leaves it and the rest armed and due for the next wake.
  async dispatchDue(executors: ScheduleExecutors, canStart?: () => boolean): Promise<readonly ScheduleEntry[]> {
    const now = this.deps.now();
    this.reapQuarantine(now);
    const { entries, unreadable } = this.dueEntries(now);
    if (unreadable > 0) console.log(JSON.stringify({ hop: 'schedule_row_invalid', ok: false, count: unreadable }));
    const due = entries.slice(0, MAX_DUE_PER_ALARM);
    const dispatched: ScheduleEntry[] = [];

    try {
      for (const entry of due) {
        if (canStart?.() === false) break;
        let fresh = this.read(entry.id);
        if (fresh === null || fresh.status !== 'armed' || fresh.due_at > now + DUE_LOOKAHEAD_MS) {
          continue;
        }
        // Telegram final already committed before a crash at executor-return/complete.
        // Advance scheduling without replaying its model/tools; outbox owns delivery settlement.
        if (this.hasCommittedFinal(fresh)) {
          this.complete(fresh, now);
          continue;
        }
        // C3 dedupe: an occurrence still running (or crashed-and-unsettled) blocks this fire.
        // The skip is recorded as a missed row, then the schedule advances past it.
        if (this.hasRunningRun(fresh.id, fresh.occurrence_at)) {
          this.recordMissed(fresh, fresh.occurrence_at, now);
          this.advanceWithoutFiring(fresh, now);
          continue;
        }
        // C3 missed-run policy: after a gap, fire only the latest elapsed occurrence once and
        // record every skipped intermediate occurrence as 'missed' - never a catch-up burst.
        const { occurrences, gapRemaining } = this.occurrenceChain(fresh, now);
        if (gapRemaining) {
          // Gap larger than one delivery's budget: record the whole walked chunk as missed
          // (the last walked occurrence stays unfired), advance the cursor, and let the
          // immediate rearm drain the rest over the next deliveries. Firing here would be a
          // catch-up burst: occurrences[last] is not the latest elapsed occurrence (C3
          // no-burst invariant), and the repeat fire retries were wedging the isolate.
          for (const missedAt of occurrences) {
            this.recordMissed(fresh, missedAt, now);
          }
          this.pinOccurrence(fresh, occurrences[occurrences.length - 1]!, now);
          continue;
        }
        if (occurrences.length > 1) {
          for (const missedAt of occurrences.slice(0, -1)) {
            this.recordMissed(fresh, missedAt, now);
          }
          this.pinOccurrence(fresh, occurrences[occurrences.length - 1]!, now);
          const repinned = this.read(fresh.id);
          if (repinned === null) continue;
          fresh = repinned;
        }
        const bumped = this.bumpAttempt(fresh.id, now);
        const runId = this.recordRunStart(bumped, now);
        try {
          const executor = executors[bumped.kind];
          if (executor === undefined) {
            // Scheduler-handoff failure: the run never reached the executor.
            this.settleRun(runId, 'failed', 'scheduler_handoff', now);
            throw new Error(`no scheduler executor for ${bumped.kind}`);
          }
          const delivery = await executor(bumped);
          if (delivery === 'waiting_on_model') {
            this.waitForModel(bumped, now);
            this.settleRun(runId, 'failed', 'run', now);
            continue;
          }
          this.complete(bumped, now);
          if (bumped.attempts > 1) logSchedule('schedule_resume', bumped.kind, 'recovered', bumped.attempts - 1, now);
          if (delivery !== 'delivery_pending') this.settleRun(runId, 'ok', null, now);
          else { this.markHeartbeatDecision(runId, 'acted'); this.markDelivery(runId, 'pending'); }
          dispatched.push(bumped);
        } catch (err) {
          if (isCrashInjectionError(err)) {
            // No settle: a row stuck in 'running' is the crashed-run evidence.
            throw err;
          }
          if (this.hasCommittedFinal(bumped)) {
            this.complete(bumped, now);
            this.markHeartbeatDecision(runId, 'acted');
            this.markDelivery(runId, 'pending');
            dispatched.push(bumped);
            continue;
          }
          const disposition = this.applyFailurePolicy(bumped, now, err);
          if (this.runOutcome(runId) === 'running') {
            this.settleRun(runId, disposition === 'quarantined' ? 'quarantined' : 'failed', 'run', now);
          }
          if (shouldPropagateDurabilityInvariant(bumped.kind, err)) {
            throw err;
          }
        }
      }
      return dispatched;
    } finally {
      await this.rearm();
    }
  }

  private hasCommittedFinal(entry: ScheduleEntry): boolean {
    if (entry.kind !== 'reminder' && entry.kind !== 'heartbeat' && entry.kind !== 'standing_order') return false;
    const finals = this.storage.kv.get<readonly FinalRecord[]>(FINAL_OUTBOX_KEY) ?? [];
    if (entry.kind === 'standing_order') {
      const queued = standingOrderFinalId(entry.id, entry.occurrence_at);
      return finals.some(record => record.standingOrder !== undefined && record.id === queued);
    }
    return finals.some(record => {
      const receipt = entry.kind === 'reminder' ? record.reminder : record.heartbeat;
      return receipt?.id === entry.id && receipt.occurrence === entry.occurrence_at;
    });
  }

  private dueEntries(now: number): Readonly<{ entries: ScheduleEntry[]; unreadable: number }> {
    const { entries, unreadable } = readable(this.sql
      .exec<ScheduleSqlRow>(
        `SELECT *
           FROM schedule
          WHERE status = 'armed' AND due_at <= ?`,
        now + DUE_LOOKAHEAD_MS,
      )
      .toArray());
    return { entries: entries.sort(compareScheduleEntries), unreadable };
  }

  private bumpAttempt(id: string, now: number): ScheduleEntry {
    this.sql.exec(
      `UPDATE schedule
          SET attempts = attempts + 1,
              last_fired_at = ?,
              updated_at = ?
        WHERE id = ? AND status = 'armed'`,
      now,
      now,
      id,
    );
    const entry = this.read(id);
    if (entry === null) throw new Error(`bumpAttempt: no schedule ${id}`);
    return entry;
  }

  private complete(entry: ScheduleEntry, now: number): void {
    if (entry.recurrence === null) {
      this.sql.exec(
        'DELETE FROM schedule WHERE id = ? AND updated_at = ?',
        entry.id,
        entry.updated_at,
      );
      return;
    }
    const next = nextOccurrence(entry.recurrence, now);
    this.sql.exec(
      `UPDATE schedule
          SET occurrence_at = ?,
              due_at = ?,
              attempts = 0,
              last_fired_at = ?,
              status = 'armed',
              quarantined_until = NULL,
              updated_at = ?
        WHERE id = ? AND updated_at = ?`,
      next,
      next,
      now,
      now,
      entry.id,
      entry.updated_at,
    );
  }

  private applyFailurePolicy(entry: ScheduleEntry, now: number, err: unknown): 'quarantined' | 'retry' {
    const reason = err instanceof Error ? err.name : 'unknown';
    if (entry.kind === 'loop_run') {
      const delay = Math.min(PRODUCT_RETRY_DELAY_MS * 2 ** Math.max(0, entry.attempts - 1), LOOP_RUN_RETRY_CAP_MS);
      this.sql.exec('UPDATE schedule SET due_at = ?, updated_at = ? WHERE id = ? AND updated_at = ?', now + delay, now, entry.id, entry.updated_at);
      logSchedule('schedule_retry', entry.kind, reason, entry.attempts, now + delay);
      return 'retry';
    }
    if (scheduleKindCanQuarantine(entry.kind) && entry.attempts >= QUARANTINE_AFTER_ATTEMPTS) {
      logSchedule('schedule_quarantine', entry.kind, reason, entry.attempts, now + QUARANTINE_MS);
      this.sql.exec(
        `UPDATE schedule
            SET status = 'quarantined',
                quarantined_until = ?,
                updated_at = ?
          WHERE id = ? AND updated_at = ?`,
        now + QUARANTINE_MS,
        now,
        entry.id,
        entry.updated_at,
      );
      return 'quarantined';
    }
    const delay = scheduleKindCanQuarantine(entry.kind)
      ? PRODUCT_RETRY_DELAY_MS * entry.attempts
      : Math.min(PRODUCT_RETRY_DELAY_MS * entry.attempts, DURABILITY_RETRY_CAP_MS);
    this.sql.exec(
      `UPDATE schedule
          SET due_at = ?,
              updated_at = ?
        WHERE id = ? AND updated_at = ?`,
      now + delay,
      now,
      entry.id,
      entry.updated_at,
    );
    logSchedule('schedule_retry', entry.kind, reason, entry.attempts, now + delay);
    return 'retry';
  }

  private waitForModel(entry: ScheduleEntry, now: number): void {
    this.sql.exec(
      `UPDATE schedule
          SET attempts = 0,
              due_at = ?,
              updated_at = ?
        WHERE id = ? AND updated_at = ?`,
      now + MODEL_PROBE_MS,
      now,
      entry.id,
      entry.updated_at,
    );
  }

  // C4 run history: one row per fire, inserted before dispatch (recordRunStart) and settled
  // exactly once (settleRun no-ops on an already-settled row, so the no-executor path can
  // settle before rethrowing). Crash-injection rethrows leave the row 'running' on purpose.
  private recordRunStart(entry: ScheduleEntry, now: number): string {
    // The id's run ordinal comes from the append-only history, not schedule.attempts:
    // policy state resets (schedule upsert, quarantine reap) but history never does, so
    // a retry after a reset can never collide with a crashed run's row. The highest ordinal, not the count: a settled row
    // moved to the history archive leaves a gap that a count would land back on.
    const [lower, upper] = occurrenceIdRange(entry.id, entry.occurrence_at);
    const prior = this.sql
      .exec<{ n: number }>(
        'SELECT COALESCE(MAX(attempt), 0) AS n FROM schedule_runs WHERE +schedule_id = ? AND id >= ? AND id < ?',
        entry.id,
        lower,
        upper,
      )
      .one().n;
    const ordinal = prior + 1;
    const runId = `${entry.id}:${entry.occurrence_at}:${ordinal}`;
    this.sql.exec(
      `INSERT INTO schedule_runs (id, schedule_id, kind, fired_at, attempt) VALUES (?, ?, ?, ?, ?)`,
      runId,
      entry.id,
      entry.kind,
      now,
      ordinal,
    );
    return runId;
  }

  // Heartbeat decision + delivery lifecycle (C2/H1): the tick executor records WHAT it
  // decided (quiet vs acted) and how the SEND went, on its own running row, separately
  // from the run outcome. delivery 'pending' means decided-but-unconfirmed: a crash there
  // leaves outcome 'running' + delivery 'pending', which recovery must re-deliver - never
  // treat a pending tick as delivered.
  runningRunId(scheduleId: string, occurrenceAt: number): string | null {
    const [lower, upper] = occurrenceIdRange(scheduleId, occurrenceAt);
    const row = this.sql
      .exec<{ id: string }>(
        `SELECT id FROM schedule_runs WHERE +schedule_id = ? AND id >= ? AND id < ? AND outcome = 'running' ORDER BY attempt DESC, id DESC LIMIT 1`,
        scheduleId,
        lower,
        upper,
      )
      .toArray()[0];
    return row?.id ?? null;
  }

  // Terminal delivery state already recorded for this occurrence by an earlier attempt.
  // DO alarms are at-least-once: 'sent'/'failed' are never re-sent; only a row stuck at
  // 'pending' (crashed mid-delivery) is recovered by acting again.
  occurrenceDelivery(scheduleId: string, occurrenceAt: number): 'sent' | 'failed' | null {
    const [lower, upper] = occurrenceIdRange(scheduleId, occurrenceAt);
    const row = this.sql
      .exec<{ delivery: string }>(
        `SELECT delivery FROM schedule_runs WHERE +schedule_id = ? AND id >= ? AND id < ? AND delivery IN ('sent', 'failed') ORDER BY id LIMIT 1`,
        scheduleId,
        lower,
        upper,
      )
      .toArray()[0];
    return (row?.delivery as 'sent' | 'failed' | undefined) ?? null;
  }

  markHeartbeatDecision(runId: string, result: 'quiet' | 'acted'): void {
    this.sql.exec(
      `UPDATE schedule_runs SET heartbeat_result = ? WHERE id = ? AND outcome = 'running'`,
      result,
      runId,
    );
  }

  markDelivery(runId: string, delivery: 'pending' | 'sent' | 'failed'): void {
    this.sql.exec(
      `UPDATE schedule_runs SET delivery = ? WHERE id = ? AND outcome = 'running'`,
      delivery,
      runId,
    );
  }

  settleDelivery(runId: string, delivered: boolean): void {
    this.markHeartbeatDecision(runId, 'acted');
    this.markDelivery(runId, delivered ? 'sent' : 'failed');
    this.settleRun(runId, delivered ? 'ok' : 'quarantined', delivered ? null : 'delivery', this.deps.now());
  }

  // The owner cancelled the work before it was sent: the run did not fail, and no delivery was attempted.
  settleCancelled(runId: string): void {
    this.sql.exec(`UPDATE schedule_runs SET delivery = NULL WHERE id = ? AND outcome = 'running'`, runId);
    this.settleRun(runId, 'ok', null, this.deps.now());
  }

  private settleRun(runId: string, outcome: 'ok' | 'failed' | 'quarantined' | 'missed', errorClass: 'run' | 'scheduler_handoff' | 'delivery' | null, now: number): void {
    this.sql.exec(
      `UPDATE schedule_runs
          SET outcome = ?, error_class = ?, settled_at = ?, duration_ms = ? - fired_at
        WHERE id = ? AND outcome = 'running'`,
      outcome,
      errorClass,
      now,
      now,
      runId,
    );
  }

  private hasRunningRun(scheduleId: string, occurrenceAt: number): boolean {
    const [lower, upper] = occurrenceIdRange(scheduleId, occurrenceAt);
    // Preserve crashed attempts as evidence; a later terminal attempt of that exact
    // occurrence supersedes them. Removing the numeric attempt suffix isolates its prefix,
    // and that prefix's occurrence range lets the lookup search the primary key.
    const prefix = 'substr(running.id, 1, length(running.id) - length(CAST(running.attempt AS TEXT)))';
    return (
      this.sql
        .exec(
          `SELECT 1 FROM schedule_runs AS running
            WHERE running.schedule_id = ? AND running.outcome = 'running' AND NOT (running.id >= ? AND running.id < ?)
              AND NOT EXISTS (
                SELECT 1 FROM schedule_runs AS recovered
                 WHERE recovered.id >= ${prefix} AND recovered.id < substr(${prefix}, 1, length(${prefix}) - 1) || ';'
                   AND +recovered.schedule_id = running.schedule_id
                   AND recovered.attempt > running.attempt
                   AND (recovered.outcome = 'ok' OR recovered.delivery IN ('sent', 'failed'))
                   AND recovered.id = ${prefix} || recovered.attempt
              )
            LIMIT 1`,
          scheduleId,
          lower,
          upper,
        )
        .toArray().length > 0
    );
  }

  // Missed rows use attempt 0: real fires start at attempt 1, so the skip record never
  // collides with the run row of an occurrence that did fire. ON CONFLICT keeps a retried
  // alarm (at-least-once) from double-recording the same skip.
  private recordMissed(entry: ScheduleEntry, occurrenceAt: number, now: number): void {
    this.sql.exec(
      `INSERT INTO schedule_runs (id, schedule_id, kind, fired_at, attempt, outcome, settled_at, duration_ms)
       SELECT ?, ?, ?, ?, 0, 'missed', ?, 0
       WHERE NOT EXISTS (
         SELECT 1 FROM schedule_runs WHERE +schedule_id = ? AND id >= ? AND id < ?
       )`,
      `${entry.id}:${occurrenceAt}:0`,
      entry.id,
      entry.kind,
      occurrenceAt,
      now,
      entry.id,
      ...occurrenceIdRange(entry.id, occurrenceAt),
    );
  }

  // Bounded walk: a fire records at most MAX_MISSED_CHAIN skipped occurrences. Gaps beyond
  // the cap fire the last walked occurrence - the walk stays O(cap) no matter how stale the
  // stored occurrence is (an unbounded walk over a years-old occurrence kills the isolate).
  private occurrenceChain(entry: ScheduleEntry, now: number): { occurrences: number[]; gapRemaining: boolean } {
    if (entry.recurrence === null) return { occurrences: [entry.occurrence_at], gapRemaining: false };
    const occurrences = [entry.occurrence_at];
    let cursor = entry.occurrence_at;
    while (cursor <= now && occurrences.length < MAX_MISSED_CHAIN) {
      const next = nextOccurrence(entry.recurrence, cursor);
      if (next <= cursor || next > now) break;
      occurrences.push(next);
      cursor = next;
    }
    // gapRemaining: the walk hit the per-delivery cap AND at least one more elapsed
    // occurrence exists beyond it. The caller must NOT fire in this state -
    // occurrences[last] is mid-gap, not the latest. One extra look-ahead keeps the exact
    // cap-boundary case (gap exactly cap-1 long) on the fire path.
    let gapRemaining = false;
    if (cursor <= now && occurrences.length >= MAX_MISSED_CHAIN) {
      const next = nextOccurrence(entry.recurrence, cursor);
      gapRemaining = next > cursor && next <= now;
    }
    return { occurrences, gapRemaining };
  }

  private pinOccurrence(entry: ScheduleEntry, occurrenceAt: number, now: number): void {
    this.sql.exec(
      `UPDATE schedule
          SET occurrence_at = ?,
              due_at = ?,
              updated_at = ?
        WHERE id = ? AND updated_at = ?`,
      occurrenceAt,
      occurrenceAt,
      now,
      entry.id,
      entry.updated_at,
    );
  }

  private advanceWithoutFiring(entry: ScheduleEntry, now: number): void {
    if (entry.recurrence === null) {
      // One-shot: the missed row is the record; the entry is done.
      this.sql.exec('DELETE FROM schedule WHERE id = ? AND updated_at = ?', entry.id, entry.updated_at);
      return;
    }
    const next = nextOccurrence(entry.recurrence, now);
    this.sql.exec(
      `UPDATE schedule
          SET occurrence_at = ?,
              due_at = ?,
              attempts = 0,
              updated_at = ?
        WHERE id = ? AND updated_at = ?`,
      next,
      next,
      now,
      entry.id,
      entry.updated_at,
    );
  }

  private runOutcome(runId: string): string | null {
    const row = this.sql
      .exec<{ outcome: string }>('SELECT outcome FROM schedule_runs WHERE id = ?', runId)
      .toArray()[0];
    return row?.outcome ?? null;
  }

  private reapQuarantine(now: number): void {
    for (const row of this.sql.exec<{ kind: ScheduleKind; attempts: number; quarantined_until: number }>(`SELECT kind, attempts, quarantined_until FROM schedule WHERE ${PAUSE_ENDED}`, now)) {
      logSchedule('schedule_resume', row.kind, 'pause_ended', row.attempts, row.quarantined_until);
    }
    this.sql.exec(
      `UPDATE schedule
          SET status = 'armed',
              attempts = 0,
              due_at = quarantined_until,
              occurrence_at = quarantined_until,
              quarantined_until = NULL,
              updated_at = ?
        WHERE ${PAUSE_ENDED}`,
      now,
      now,
    );
  }

  // The schedule's next entry: the wake rearm() passes to the arbiter.
  nextWake(): number | null {
    return nextWakeBound(readable(this.sql.exec<ScheduleSqlRow>('SELECT * FROM schedule').toArray()).entries);
  }

  // The first wake after a time among entries not of these kinds: the next run of the model, when the kinds are the upkeep
  // that runs none.
  nextWakeAfter(after: number, kinds: ReadonlySet<string>): number | null {
    const later = readable(this.sql.exec<ScheduleSqlRow>('SELECT * FROM schedule').toArray()).entries
      .filter((entry) => !kinds.has(entry.kind) && (entry.status === 'armed' ? entry.due_at : entry.quarantined_until ?? 0) > after);
    return nextWakeBound(later);
  }

  async rearm(): Promise<void> {
    await rearmSharedAlarm(this.storage, this.nextWake(), this.deps.now());
  }
}

// Queries over this range write `+schedule_id = ?`: the unary plus keeps the exact-schedule filter but stops SQLite from
// choosing the schedule_id index, which walks every run the schedule ever had, over the primary-key range it bounds.
// workerd SQLite enforces a ~50-byte LIKE/GLOB pattern limit
// (SQLITE_LIMIT_LIKE_PATTERN_LENGTH), and a real schedule id alone exceeds it
// ("handoff:<uuid>" plus the occurrence suffix), so occurrence-prefix matching cannot
// use LIKE. Every run id for an occurrence starts with "<scheduleId>:<occurrenceAt>:"
// and the next ASCII byte after ':' (0x3A) is ';' (0x3B), so the half-open range
// [lower, upper) matches exactly that prefix and stays index-friendly.
function occurrenceIdRange(scheduleId: string, occurrenceAt: number): readonly [string, string] {
  return [`${scheduleId}:${occurrenceAt}:`, `${scheduleId}:${occurrenceAt};`];
}

function isCrashInjectionError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('crash-injection:');
}

function shouldPropagateDurabilityInvariant(kind: ScheduleKind, err: unknown): boolean {
  if (scheduleKindCanQuarantine(kind) || !(err instanceof Error)) return false;
  return /invalid option|no outbox row|journal\/outbox delivery state mismatch/i.test(
    err.message,
  );
}

// A row this Worker cannot read is skipped and left exactly as it is. After a rollback, an older Worker can meet a kind
// or field only a newer one writes: throwing would stop every other job for this owner, and rewriting or quarantining
// the row would keep the newer Worker from running it after the roll-forward. Skipped rows also set no wake time, so a
// due one cannot keep the alarm firing.
function readable(rows: readonly ScheduleSqlRow[]): { entries: ScheduleEntry[]; unreadable: number } {
  const entries: ScheduleEntry[] = [];
  let unreadable = 0;
  for (const row of rows) {
    try { entries.push(toEntry(row)); } catch { unreadable += 1; }
  }
  return { entries, unreadable };
}

function toEntry(row: ScheduleSqlRow): ScheduleEntry {
  return scheduleEntrySchema.parse({
    id: row.id,
    kind: row.kind,
    occurrence_at: row.occurrence_at,
    due_at: row.due_at,
    recurrence: row.recurrence_json === null ? null : JSON.parse(row.recurrence_json),
    payload_refs: JSON.parse(row.payload_json),
    status: row.status,
    attempts: row.attempts,
    last_fired_at: row.last_fired_at,
    quarantined_until: row.quarantined_until,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

// Loop runs go first among owner work, after reminders, which keep their exact minute.
const rank = (kind: ScheduleKind) => (kind === 'loop_run' ? scheduleKindPriority.reminder + 0.5 : scheduleKindPriority[kind]);
function compareScheduleEntries(a: ScheduleEntry, b: ScheduleEntry): number {
  return (
    rank(a.kind) - rank(b.kind) ||
    a.due_at - b.due_at ||
    a.id.localeCompare(b.id)
  );
}

export function nextOccurrence(recurrence: ScheduleRecurrence, now: number): number {
  if (recurrence.type === 'interval') {
    const phase = recurrence.phase_ms % recurrence.every_ms;
    const next =
      Math.floor((Math.max(now, 0) - phase) / recurrence.every_ms + 1) *
        recurrence.every_ms +
      phase;
    return next > now ? next : next + recurrence.every_ms;
  }
  if (recurrence.type === 'cron') {
    const schedule = parseCronExpression(recurrence.expression);
    if (schedule === null) throw new Error(`invalid cron recurrence: ${recurrence.expression}`);
    const next = nextCronOccurrence(schedule, recurrence.timezone, now);
    if (next === null) throw new Error(`cron recurrence has no occurrence within scan bound: ${recurrence.expression}`);
    return next;
  }
  if (recurrence.type === 'daily_local') return nextDailyLocalOccurrence(recurrence.time, recurrence.timezone, now);
  const current = localParts(now, recurrence.timezone);
  let date = localDate(current);
  const [hour, minute] = recurrence.time.split(':').map(Number) as [number, number];
  for (let day = 0; day < 8; day += 1) {
    const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
    const matches = recurrence.type === 'weekdays_local' ? weekday >= 1 && weekday <= 5 : weekday === recurrence.weekday;
    if (matches && !(day === 0 && current.hour * 60 + current.minute >= hour * 60 + minute)) {
      const candidate = findLocalOccurrence(date, hour, minute, recurrence.timezone, now);
      if (sameLocalDate(localParts(candidate, recurrence.timezone), date)) return candidate;
    }
    date = addLocalDays(date, 1);
  }
  throw new Error('No owner-local recurrence occurrence within one week');
}

export function nextDailyLocalOccurrence(time: string, timezone: string, now: number): number {
  const [hourText, minuteText] = time.split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const local = localParts(now, timezone);
  const targetMinutes = hour * 60 + minute;
  const localMinutes = local.hour * 60 + local.minute;
  const targetDate =
    localMinutes < targetMinutes ? localDate(local) : addLocalDays(localDate(local), 1);
  return findLocalOccurrence(targetDate, hour, minute, timezone, now);
}

type LocalDate = { year: number; month: number; day: number };

function localParts(at: number, timezone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = localFormatter(timezone).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

function localDate(parts: LocalDate): LocalDate {
  return { year: parts.year, month: parts.month, day: parts.day };
}

function addLocalDays(date: LocalDate, days: number): LocalDate {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

// Formatter construction dominates localParts; cache one per timezone (immutable, safe to share).
const LOCAL_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
function localFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = LOCAL_FORMATTERS.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    LOCAL_FORMATTERS.set(timezone, formatter);
  }
  return formatter;
}

function findLocalOccurrence(
  date: LocalDate,
  hour: number,
  minute: number,
  timezone: string,
  after: number,
): number {
  const targetMinutes = hour * 60 + minute;
  const searchStart = Date.UTC(date.year, date.month - 1, date.day) - 24 * 60 * 60_000;
  const searchEnd = Date.UTC(date.year, date.month - 1, date.day + 1) + 24 * 60 * 60_000;
  let fallback: number | null = null;

  // Hour-step to the bracketing hour first, then refine by minute: a flat minute scan over
  // the 3-day window costs up to 4320 tz computations per call, and the missed-run walk
  // calls this up to MAX_MISSED_CHAIN times per delivery (isolate-killing CPU). Semantics
  // are unchanged: same first-match-wins, same first-later-time fallback, same next-day
  // recursion - only the scan order is coarsened before refinement.
  for (let hourStart = searchStart; hourStart <= searchEnd; hourStart += 3_600_000) {
    const hourEnd = Math.min(hourStart + 3_600_000 - 60_000, searchEnd);
    const first = localParts(hourStart, timezone);
    const last = localParts(hourEnd, timezone);
    const spanCoversDate = sameLocalDate(first, date) || sameLocalDate(last, date) ||
      (new Date(Date.UTC(first.year, first.month - 1, first.day)) < new Date(Date.UTC(date.year, date.month - 1, date.day)) &&
       new Date(Date.UTC(last.year, last.month - 1, last.day)) > new Date(Date.UTC(date.year, date.month - 1, date.day)));
    if (!spanCoversDate) continue;
    for (let at = hourStart; at <= hourEnd; at += 60_000) {
      if (at <= after) continue;
      const parts = localParts(at, timezone);
      if (!sameLocalDate(parts, date)) continue;
      const localMinutes = parts.hour * 60 + parts.minute;
      if (localMinutes === targetMinutes) return at;
      if (localMinutes > targetMinutes && fallback === null) fallback = at;
    }
  }

  return fallback ?? findLocalOccurrence(addLocalDays(date, 1), hour, minute, timezone, after);
}

function sameLocalDate(parts: LocalDate, date: LocalDate): boolean {
  return parts.year === date.year && parts.month === date.month && parts.day === date.day;
}
