import { replaceLiteralText, type LLMToolTurn, type TaskProfile, type TaskResult } from '@waldo/contracts';
import type { TaintedActionOutcome } from '../channels/approvals';
import { TASK_JOBS_TABLE_SCHEMA } from '../do-schema';
import { FORGOTTEN, projectionValueHolds } from '../memory/claims';
import type { ForgetStore } from '../memory/forget-purge';
import type { HistoryArchive } from '../history/archive';
import { md5Hex } from '../channels/md5';
import { ClosedRunError } from '../channels/run-effect-scope';

// The job book: the owner object's record of every task it handed to a worker and every turn it retries itself. The owner
// object is its only writer and the single retry owner. Every transition compares (id, attempt, lease_token, status), so a
// worker call from an old attempt, a cancelled job or a duplicate report changes nothing and is told it was fenced.

type Sql = Pick<SqlStorage, 'exec'>;
export type JobKind = 'task' | 'retry_turn' | 'approval_replay';
// awaiting_owner: a task's worker reached a step only the owner can approve. The job holds no lease and no running slot, its
// checkpoint names the step and its card, and it waits for the decision or its deadline.
export type JobStatus = 'queued' | 'running' | 'awaiting_owner' | 'reported' | 'applied' | 'cancelled' | 'parked';
export type JobOutcome = TaskResult['status'];
// no_progress: the progress watchdog (watchdog.ts) found the worker kept on without getting closer to its brief after a nudge.
export type ParkReason = 'crashed' | 'provider_unavailable' | 'uncertain_effect' | 'deadline' | 'brief_changed' | 'no_progress';
export type CancelReason = 'owner' | 'forgotten';

// Reader jobs the brain starts on its own schedule, not because the owner asked. Their origin names the job.
// owner_lookup is the one the owner's consent starts, not a schedule: it looks the owner up on the public web once per yes.
// intervention was Waldo's retired look across the owner's plate; a queued one settles quietly (scheduler/retired-kinds.ts).
// health_intake is the first read of the owner's health history, once per owner (onboarding/health-intake.ts).
// get_to_know_you is the first-week read of the owner's own mail, calendar, files and contacts, once per owner.
// weekly_review is the weekly review of the life model (memory/weekly-review.ts); constellation_join joins spots into the map
// (memory/constellation-join.ts); memory_pass learns from the day's conversation (memory/memory-pass.ts).
export type MachineJob = 'heartbeat' | 'update_sweep' | 'meeting_prep' | 'owner_lookup' | 'intervention' | 'get_to_know_you' | 'health_intake' | 'weekly_review' | 'constellation_join' | 'memory_pass' | 'memory_sources' | 'setup_follow_ups';
export const MACHINE_ORIGIN = 'machine:';
export const isMachine = (row: Pick<JobRow, 'origin'>): boolean => row.origin.startsWith(MACHINE_ORIGIN);
// What a machine job was started on: a digest of its inputs, the scope it holds open (one open job per job and scope), the
// refs of the items it was given, the connection its data came from, the schedule run that started it, and the record its
// data was written to (an update sweep's update_cards row).
export type MachineBrief = Readonly<{
  job: MachineJob; input_digest: string; scope: string; refs: readonly string[];
  source?: Readonly<{ connection_id: string }>; run_id?: string; record_id?: number;
  // Refs whose words the worker was not shown because they carry health values: the brain judges those itself.
  withheld?: readonly string[];
  // The tool rounds the job's whole run gets, where it is fewer than any task's.
  max_rounds?: number;
}>;

// A task worker's frozen brief: the words the model wrote in start_task plus the owner's clock, so the worker can reason
// about dates without seeing the conversation. outside_text: the turn that wrote it had read someone else's words, so its
// title is not repeated to the owner as Waldo's own. The job's taint says more: it also turns external once the worker reads.
// owner_approved: that turn's start_task ran from the owner's own card, so a profile holding mail and the web together keeps both.
// conversation_ref: the app thread's chain the task was started in, so its report answers there; absent for main and every
// other surface. asked_in: the surface and conversation the owner asked in, so the report answers there wherever the card for
// it was approved. The host's, never the worker's: the claim leaves both out.
// A machine job's brief is written by the brain instead, and says so.
export type TaskBrief = Readonly<{
  title: string; goal: string; context: string; done_when: string;
  effort: 'standard' | 'deep'; timezone?: string; started_at: number; outside_text?: true; owner_approved?: true; conversation_ref?: string; asked_in?: Readonly<{ surface: string; conversation_ref: string }>; machine?: MachineBrief;
}>;
// A turn the brain retries after every provider failed: the owner's message, the chain it belongs to, and the time the
// floor reply promised an answer by.
// flagged: the turn's model had flagged stranger content in it as malicious, so its retry starts flagged.
export type RetryBrief = Readonly<{ message_ref: string; text: string; conversation_ref: string; said_at: number; promised_by: number; flagged?: true }>;
// An approval card the owner said yes to, frozen at the decision: the call exactly as the card showed it and the digest
// the card was approved under. The brain runs it once, later, under the job's own run scope.
export type ReplayBrief = Readonly<{ approval_id: string; tool: string; args: Record<string, unknown>; args_digest: string; approved_at: number }>;
export type ReplayOutcome = TaintedActionOutcome;
// The step a job waits on the owner for: the card raised for it and the worker's call exactly as the card froze it, and once
// the owner has decided, the decision the next attempt resumes with.
// An approved step runs once as the card's own replay job; its outcome is what the job resumes with.
export type AskedStep = Readonly<{ approval_id: string; call: Readonly<{ call_id: string; name: string; arguments: string }>; decision?: 'approved' | 'declined' }>;
// A change the owner's turn made to a task's work after it started (steer_task). It rides with the checkpoint, the state every
// later attempt resumes from, so the brief and its digest stay frozen and the job keeps its id. key: the turn and tool call
// that made it, so a replayed call adds nothing. shown: the attempt whose claim first showed it to a worker; until then an
// interrupt ends the running attempt at its next checkpoint, and either kind turns its report into a new attempt.
// outside_text: the turn that wrote it had read someone else's words; owner_approved: it ran from the owner's own card for this
// change (tasks/profiles jobTools).
export type Steer = Readonly<{ key: string; text: string; mode: 'interrupt' | 'enqueue'; at: number; shown?: number; outside_text?: true; owner_approved?: true }>;
// draft: the result an attempt reported while a change waited for it, which the next attempt finishes from.
// flagged: the worker flagged stranger content in this job as malicious (flag_stranger_content); kept by the brain, never sent to a worker.
export type Checkpoint = Readonly<{ turns: readonly LLMToolTurn[]; asked?: AskedStep; steers?: readonly Steer[]; draft?: TaskResult; flagged?: true }>;

export type JobRow = Readonly<{
  id: string; kind: JobKind; profile: TaskProfile | null; idempotency_key: string; origin: string; surface: string;
  brief_json: string; brief_digest: string; status: JobStatus; attempt: number; lease_token: string | null; lease_until: number | null;
  crashes: number; deferrals: number; due_at: number | null; deadline_at: number; checkpoint_seq: number; checkpoint_json: string | null; inflight_json: string | null;
  taint: 'external' | null; result_json: string | null; outcome: JobOutcome | null; park_reason: ParkReason | null; cancel_reason: CancelReason | null;
  rounds: number; cost_usd: number; notes_sent: number; last_note_at: number | null; park_retries: number; created_at: number; updated_at: number; settled_at: number | null;
}>;
export type TaskTicket = Readonly<{ jobId: string; attempt: number; token: string }>;

// A worker holds its attempt while it keeps calling in: every claim, tool call and checkpoint renews the lease. Two minutes
// covers the longest single call a worker makes (a model round with a large context, or a browser step) with room to spare.
export const TASK_LEASE_MS = 120_000;
// A job that crashed this many times is parked and the owner hears what finished and what is left (pi-durable parks after
// five restarts; a worker here also resumes from its last checkpoint, so three lost attempts already mean something is wrong).
export const TASK_MAX_CRASHES = 3;
// A job may wait hours, such as for a live-view login, but never forever.
export const TASK_DEADLINE_MS = 6 * 60 * 60_000;
// A job is not started or rejoined past its deadline: it parks, and the owner hears it ran out of time, rather than getting
// work or an answer they stopped waiting for. A wake set for the deadline itself fires a little after it, and that last try
// still runs, so the deadline holds after this much grace.
export const JOB_START_GRACE_MS = 5 * 60_000;
// Task workers one owner runs at once. Each makes model calls back to back, so more at once multiplies the owner's spend per
// minute and draws on the same provider rate limits as their chat. A job past this waits in the queue, never refused, and
// starts when a running one reports.
export const TASK_MAX_RUNNING = 3;
// An approved action runs within this time of the approval or not at all: the owner said yes to the page as it was then,
// and a browser step that has waited longer behind other work no longer acts on what they saw.
export const REPLAY_DEADLINE_MS = 30 * 60_000;
// The loop breaker on tasks (owner ruling, 30 November: count caps become the spend budget). How many tasks an owner may
// have open, start in a turn, or how often one may change, is not counted: paid worker time is bounded by the owner's spend
// (the worker's spend ceiling, and the monthly hard stop on Waldo's own work), and concurrency by TASK_MAX_RUNNING (a job past
// it waits). These catch only a runaway or injected turn starting or changing tasks in a loop: set high, per hour.
export const TASK_STARTS_PER_HOUR = 30;
export const TASK_STEERS_PER_HOUR = 12;
const HOUR_MS = 60 * 60_000;
// Settled rows kept for the console and audit. Older ones are dropped, newest kept, so an owner who runs tasks for years does
// not grow the object's storage without bound; nothing open is ever dropped.
export const TASK_SETTLED_KEPT = 200;
// Machine jobs one owner runs at once, apart from the owner's task slots. Each trigger holds at most one open job per job
// and scope, but meeting prep's scope is one meeting, so a dense calendar would otherwise start a worker per meeting at once,
// each spending model calls in parallel. The rest wait in the queue and start as running ones report.
export const MACHINE_MAX_RUNNING = 2;
// Settled machine jobs are kept apart from the owner's, so a day of background checks never evicts the owner's task
// history: the newest MACHINE_SETTLED_KEPT, and every one settled within MACHINE_SETTLED_KEPT_MS.
export const MACHINE_SETTLED_KEPT = 50;
export const MACHINE_SETTLED_KEPT_MS = 48 * 60 * 60_000;

export type CreateJob = Readonly<{
  kind: JobKind; profile: TaskProfile | null; idempotencyKey: string; origin: string; surface: string;
  brief: TaskBrief | RetryBrief | ReplayBrief; dueAt: number; deadlineAt: number;
  // A job born tainted: a retried turn whose original carried someone else's words.
  taint?: 'external' | null;
}>;
export type Fenced = 'fenced';

const OPEN: readonly JobStatus[] = ['queued', 'running', 'awaiting_owner', 'reported'];
const STEERABLE: readonly JobStatus[] = ['queued', 'running', 'awaiting_owner'];
const NO_SPEND = { rounds: 0, costUsd: 0 } as const;
const SETTLED = "status IN ('applied', 'cancelled', 'parked')";
const MACHINE_ROW = `origin LIKE '${MACHINE_ORIGIN}%'`;
// What a settled row keeps of its brief: a task's title (cancel_task names it) and start time, a retry's references and
// times. The goal, the context and the owner's message are dropped with the job's progress; the digest stays as the record
// of what the job was given.
const TITLE_KEPT = 80;
// A brief can be unreadable (one an older build's literal replace cut across the JSON's own quotes); it keeps nothing, so
// neither a settle nor the trim fails on it.
const settledBrief = (row: Pick<JobRow, 'kind' | 'brief_json'>): string => {
  try {
    if (row.kind === 'retry_turn') return JSON.stringify({ ...(JSON.parse(row.brief_json) as RetryBrief), text: '' });
    // A replay keeps which card it ran and the tool, which cancel_task names; the frozen arguments came from outside text.
    if (row.kind === 'approval_replay') { const { approval_id, tool, approved_at } = JSON.parse(row.brief_json) as ReplayBrief; return JSON.stringify({ approval_id, tool, approved_at }); }
    const { title, started_at, outside_text } = JSON.parse(row.brief_json) as TaskBrief;
    return JSON.stringify({ title: title.slice(0, TITLE_KEPT), started_at, ...(outside_text ? { outside_text } : {}) });
  } catch {
    return '{}';
  }
};
// The texts a forget names, longest first: redacting a shorter text first would cut a longer one that contains it into a
// fragment. A stored value carries one when the forget purge job's readback says so: raw, spelled by an escape, or in a decoded
// JSON string or key.
const forgetTopics = (texts: readonly string[]) => [...new Set(texts.map(text => text.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
const carriesAny = (topics: readonly string[]) => (value: string | null) => value !== null && topics.some(topic => projectionValueHolds(value, topic));
type Copies = Pick<JobRow, 'id' | 'status' | 'brief_json' | 'checkpoint_json' | 'result_json'>;
const copies = (sql: Sql): Copies[] => sql.exec<Copies>('SELECT id, status, brief_json, checkpoint_json, result_json FROM task_jobs').toArray();
const columns = (row: Copies) => [row.brief_json, row.checkpoint_json, row.result_json];
type LostAttempt = Readonly<{ id: string; crashes: number; deadline_at: number; inflight_json: string | null }>;
const placeholders = (values: readonly unknown[]) => values.map(() => '?').join(', ');

export const jobBook = (sql: Sql, deps: Readonly<{ now(): number; newId(): string; newToken(): string; archive?: HistoryArchive }>) => {
  // A table an earlier build created does not admit approval replays, jobs awaiting the owner, the no_progress park or the
  // web and private profiles; it is rebuilt with every column it had, and park_retries at its default, in this synchronous
  // block, which the storage commits as one transaction.
  const made = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_jobs'").toArray()[0]?.sql;
  if (made !== undefined && (!made.includes("'approval_replay'") || !made.includes("'awaiting_owner'") || !made.includes("'no_progress'") || !made.includes("'private'"))) {
    sql.exec('DROP INDEX IF EXISTS task_jobs_open');
    sql.exec('ALTER TABLE task_jobs RENAME TO task_jobs_before_ask');
    for (const statement of TASK_JOBS_TABLE_SCHEMA) sql.exec(statement);
    const kept = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('task_jobs_before_ask')").toArray().map(({ name }) => name).join(', ');
    sql.exec(`INSERT INTO task_jobs (${kept}) SELECT ${kept} FROM task_jobs_before_ask`);
    sql.exec('DROP TABLE task_jobs_before_ask');
  }
  for (const statement of TASK_JOBS_TABLE_SCHEMA) sql.exec(statement);
  const get = (id: string): JobRow | null => sql.exec<JobRow>('SELECT * FROM task_jobs WHERE id = ?', id).toArray()[0] ?? null;
  // The ticket is current only for the attempt that holds the lease; anything else is an old, cancelled or finished attempt.
  const current = (ticket: TaskTicket): JobRow | null => {
    const row = get(ticket.jobId);
    return row && row.status === 'running' && row.attempt === ticket.attempt && row.lease_token === ticket.token ? row : null;
  };
  const renew = (ticket: TaskTicket, extra = '', ...values: SqlStorageValue[]): boolean => sql.exec(
    `UPDATE task_jobs SET lease_until = ?, updated_at = ?${extra} WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?`,
    deps.now() + TASK_LEASE_MS, deps.now(), ...values, ticket.jobId, ticket.attempt, ticket.token,
  ).rowsWritten > 0;
  // A claim hands the worker every change the job holds; the ones it had not shown yet are marked shown by this attempt.
  const showSteers = (ticket: TaskTicket, row: JobRow): JobRow => {
    const checkpoint = jobCheckpoint(row);
    if (!checkpoint.steers?.some(steer => steer.shown === undefined)) return row;
    renew(ticket, ', checkpoint_json = ?', JSON.stringify({ ...checkpoint, steers: checkpoint.steers.map(steer => ({ ...steer, shown: steer.shown ?? ticket.attempt })) }));
    return get(ticket.jobId)!;
  };
  // An attempt lost while an effect that cannot be replayed was in flight parks at once: the effect may or may not have
  // happened, and running it again blind could do it twice. Answers whether the job parked.
  const endAttempt = ({ id, crashes, deadline_at, inflight_json }: LostAttempt, now: number): boolean => {
    const reason: ParkReason | null = inflight_json !== null ? 'uncertain_effect' : now >= deadline_at ? 'deadline' : crashes + 1 >= TASK_MAX_CRASHES ? 'crashed' : null;
    sql.exec(
      reason !== null
        ? `UPDATE task_jobs SET status = 'reported', outcome = 'failed', park_reason = ?, crashes = crashes + 1, lease_token = NULL, lease_until = NULL, due_at = ?, updated_at = ? WHERE id = ? AND status = 'running'`
        : `UPDATE task_jobs SET status = 'queued', crashes = crashes + 1, lease_token = NULL, lease_until = NULL, due_at = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
      ...(reason !== null ? [reason] : []), now, now, id,
    );
    return reason !== null;
  };
  const park = (id: string, reason: ParkReason, outcome: JobOutcome = 'failed'): boolean => {
    const now = deps.now();
    return sql.exec(
      `UPDATE task_jobs SET status = 'reported', outcome = ?, park_reason = ?, lease_token = NULL, lease_until = NULL, due_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'running', 'awaiting_owner')`, outcome, reason, now, now, id,
    ).rowsWritten > 0;
  };

  // The attempt ends for a change the owner's turn made, as a provider outage ends one: no crash counted, the checkpoint kept,
  // and the job due now for the next attempt, which the jobs lane starts.
  const requeue = (ticket: TaskTicket, spend: Readonly<{ rounds: number; costUsd: number }>, checkpoint?: Checkpoint): 'steered' | Fenced => {
    const now = deps.now();
    return sql.exec(
      `UPDATE task_jobs SET status = 'queued', lease_token = NULL, lease_until = NULL, inflight_json = NULL, due_at = ?, rounds = rounds + ?, cost_usd = cost_usd + ?, updated_at = ?,
         checkpoint_json = COALESCE(?, checkpoint_json) WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?`,
      now, spend.rounds, spend.costUsd, now, checkpoint ? JSON.stringify(checkpoint) : null, ticket.jobId, ticket.attempt, ticket.token,
    ).rowsWritten > 0 ? 'steered' : 'fenced';
  };

  const byKey = (key: string): JobRow | null => sql.exec<JobRow>('SELECT * FROM task_jobs WHERE idempotency_key = ?', key).toArray()[0] ?? null;

  // Apply-once by job id: only the attempt holding the lease can report, once. A second report from the same attempt is a
  // duplicate; one from any other attempt or after a cancel is fenced and discarded.
  const finish = (ticket: TaskTicket, resultJson: string, outcome: JobOutcome, spend: Readonly<{ rounds: number; costUsd: number }>): 'accepted' | 'duplicate' | Fenced => {
    const now = deps.now();
    const written = sql.exec(
      `UPDATE task_jobs SET status = 'reported', result_json = ?, outcome = ?, inflight_json = NULL, lease_token = NULL, lease_until = NULL, due_at = ?,
         rounds = rounds + ?, cost_usd = cost_usd + ?, updated_at = ?
       WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?`,
      resultJson, outcome, now, spend.rounds, spend.costUsd, now, ticket.jobId, ticket.attempt, ticket.token,
    ).rowsWritten;
    if (written > 0) return 'accepted';
    const row = get(ticket.jobId);
    return row && row.attempt === ticket.attempt && (row.status === 'reported' || row.status === 'applied') ? 'duplicate' : 'fenced';
  };

  return {
    get,
    byKey,
    // Tasks the model started that are still open, and those the turn `origin` started in any state.
    // Tasks the owner's turns and runs started in the last hour (not Waldo's machine jobs, not the brain's own retries), for the
    // loop breaker.
    startedLastHour(): number {
      return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM task_jobs WHERE kind = 'task' AND NOT ${MACHINE_ROW} AND created_at > ?`, deps.now() - HOUR_MS).one().n;
    },
    // Intent before I/O: the row is written before any worker starts. The same idempotency key (a replayed turn's tool call)
    // returns the job it already made instead of making a second one.
    create(input: CreateJob): Readonly<{ job: JobRow; created: boolean }> {
      const existing = byKey(input.idempotencyKey);
      if (existing) return { job: existing, created: false };
      const now = deps.now();
      const id = `job_${deps.newId()}`;
      // The digest freezes the brief: a claim of a brief that no longer matches it is refused. MD5 is enough here, since it
      // guards against the row changing under the job, not against an adversary, and it is synchronous.
      const briefJson = JSON.stringify(input.brief);
      sql.exec(
        `INSERT INTO task_jobs (id, kind, profile, idempotency_key, origin, surface, brief_json, brief_digest, status, taint, due_at, deadline_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
        id, input.kind, input.profile, input.idempotencyKey, input.origin, input.surface, briefJson, md5Hex(briefJson),
        input.taint ?? null, input.dueAt, input.deadlineAt, now, now,
      );
      return { job: get(id)!, created: true };
    },
    // Starts the next attempt of a queued job: a new attempt number and token fence every earlier attempt out.
    startAttempt(id: string): TaskTicket | null {
      const token = deps.newToken();
      const now = deps.now();
      const row = sql.exec<{ attempt: number }>(
        `UPDATE task_jobs SET status = 'running', attempt = attempt + 1, lease_token = ?, lease_until = ?, due_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'queued' AND deadline_at + ? >= ? RETURNING attempt`, token, now + TASK_LEASE_MS, now, id, JOB_START_GRACE_MS, now,
      ).toArray()[0];
      if (row) return { jobId: id, attempt: row.attempt, token };
      const late = get(id);
      if (late?.status === 'queued' && late.deadline_at + JOB_START_GRACE_MS < now) park(id, 'deadline');
      return null;
    },
    // Intent before an effect that cannot be replayed: the call is recorded on the job before it runs, and cleared only by
    // the checkpoint or report that records its result. Until then the worker's own copy of the result is the only one, so an
    // attempt lost in between is known to have left the effect uncertain.
    beginEffect(ticket: TaskTicket, call: Readonly<{ tool: string; call_id: string }>): boolean {
      return renew(ticket, ', inflight_json = ?', JSON.stringify({ ...call, at: deps.now() }));
    },
    // A step refused before its handler ran (the taint gate, a hook, its schema) left nothing uncertain: its intent goes.
    endEffect(ticket: TaskTicket): boolean {
      return renew(ticket, ', inflight_json = NULL');
    },
    // A worker (re)joining its attempt: the lease renews, and the job's brief and last checkpoint come back. A rejoin while
    // an effect is still recorded in flight means the worker lost the effect's result, so the job parks instead.
    claim(ticket: TaskTicket): JobRow | Fenced | 'parked' {
      if (!renew(ticket)) return 'fenced';
      const row = get(ticket.jobId)!;
      const reason: ParkReason | null = row.inflight_json !== null ? 'uncertain_effect' : deps.now() > row.deadline_at + JOB_START_GRACE_MS ? 'deadline' : null;
      if (reason === null) return showSteers(ticket, row);
      return park(row.id, reason) ? 'parked' : 'fenced';
    },
    // Every brain-side tool call renews the lease and records whether the job has read external content.
    touch(ticket: TaskTicket, taint: 'external' | null): boolean {
      return taint === 'external' ? renew(ticket, ", taint = 'external'") : renew(ticket);
    },
    // The worker flagged stranger content in this job: it holds for every later step and attempt of the job.
    flag(ticket: TaskTicket): boolean {
      const row = current(ticket);
      return row !== null && renew(ticket, ', checkpoint_json = ?', JSON.stringify({ ...jobCheckpoint(row), flagged: true }));
    },
    // A checkpoint lands only in order: a stale or repeated sequence number (a worker replaying its alarm) is a no-op.
    // The worker sends its turns; the changes and draft the job holds stay with them. A correction not yet shown to a worker
    // ends this attempt here, between rounds, where nothing is in flight: the job queues to resume from this checkpoint with it.
    checkpoint(ticket: TaskTicket, seq: number, checkpoint: Checkpoint, spend: Readonly<{ rounds: number; costUsd: number }>): 'ok' | 'stale' | 'steered' | Fenced {
      const row = current(ticket);
      if (!row) return 'fenced';
      if (seq <= row.checkpoint_seq) return renew(ticket) ? 'stale' : 'fenced';
      const { steers, draft, flagged } = jobCheckpoint(row);
      const kept = { ...checkpoint, ...(steers ? { steers } : {}), ...(draft ? { draft } : {}), ...(flagged ? { flagged } : {}) };
      if (!renew(ticket, ', checkpoint_seq = ?, checkpoint_json = ?, inflight_json = NULL, rounds = rounds + ?, cost_usd = cost_usd + ?', seq, JSON.stringify(kept), spend.rounds, spend.costUsd)) return 'fenced';
      return steers?.some(steer => steer.mode === 'interrupt' && steer.shown === undefined) ? requeue(ticket, NO_SPEND) : 'ok';
    },
    // A report while a change waits for a worker is not the task's answer yet: the job queues for an attempt that sees the change
    // and this result as its draft, and only that attempt's report is applied. Not past the deadline, where no attempt could take
    // the change, and not with a step recorded in flight: the final round is never checkpointed, so a new attempt could run it
    // again. A later attempt that ends with nothing of its own reports the draft, so a change never costs what was found.
    report(ticket: TaskTicket, result: TaskResult, spend: Readonly<{ rounds: number; costUsd: number }>): 'accepted' | 'duplicate' | 'steered' | Fenced {
      const row = current(ticket);
      const checkpoint = row ? jobCheckpoint(row) : null;
      const unseen = checkpoint?.steers?.filter(steer => steer.shown === undefined) ?? [];
      if (row && checkpoint && unseen.length && row.inflight_json === null && deps.now() < row.deadline_at) {
        return requeue(ticket, spend, { ...checkpoint, ...(result.status === 'failed' ? {} : { draft: result }) });
      }
      const draft = checkpoint?.draft;
      const kept = draft && result.status !== 'done' && !result.findings.length && !result.proposals.length ? fromDraft(draft) : result;
      // A change no worker saw is named as not done, so the report never reads as if steer_task's "steered" came true.
      const told = unseen.length ? notDone(kept, unseen) : kept;
      return finish(ticket, JSON.stringify(told), told.status, spend);
    },
    // A change to a task that has not finished (steer_task). A finished, cancelled or settled job takes none. The job's taint only
    // ever rises: a change written in a turn that read outside text makes the report apply as tainted.
    steer(id: string, steer: Omit<Steer, 'shown'>, taint: 'external' | null): 'steered' | 'duplicate' | 'closed' | 'full' {
      const row = get(id);
      if (!row || !STEERABLE.includes(row.status)) return 'closed';
      const checkpoint = jobCheckpoint(row), steers = checkpoint.steers ?? [];
      if (steers.some(held => held.key === steer.key)) return 'duplicate';
      if (steers.filter(held => held.at > deps.now() - HOUR_MS).length >= TASK_STEERS_PER_HOUR) return 'full';
      return sql.exec(
        `UPDATE task_jobs SET checkpoint_json = ?, taint = COALESCE(?, taint), updated_at = ? WHERE id = ? AND status IN (${placeholders(STEERABLE)})`,
        JSON.stringify({ ...checkpoint, steers: [...steers, steer] }), taint, deps.now(), id, ...STEERABLE,
      ).rowsWritten > 0 ? 'steered' : 'closed';
    },
    // An approved action's attempt ends with what its replay established. The intent marker is cleared in the same write,
    // so the job is never both reported and in flight.
    reportReplay(ticket: TaskTicket, outcome: ReplayOutcome): 'accepted' | 'duplicate' | Fenced {
      return finish(ticket, JSON.stringify(outcome), REPLAY_JOB_OUTCOME[outcome.status], { rounds: 0, costUsd: 0 });
    },
    // No provider could answer: the attempt ends without counting as a crash, and the job waits for its next try. A next
    // try past the deadline parks the job instead; a try at the deadline is the last one. An effect still recorded in flight
    // was never checkpointed, so the next try could not know it happened: the job parks.
    defer(ticket: TaskTicket, dueAt: number, spend: Readonly<{ rounds: number; costUsd: number }>): 'deferred' | 'parked' | Fenced {
      const row = current(ticket);
      if (!row) return 'fenced';
      const now = deps.now();
      if (dueAt > row.deadline_at || row.inflight_json !== null) {
        return sql.exec(
          `UPDATE task_jobs SET status = 'reported', outcome = 'failed', park_reason = ?, lease_token = NULL, lease_until = NULL, due_at = ?,
             deferrals = deferrals + 1, rounds = rounds + ?, cost_usd = cost_usd + ?, updated_at = ? WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?`,
          row.inflight_json !== null ? 'uncertain_effect' : 'provider_unavailable', now, spend.rounds, spend.costUsd, now, ticket.jobId, ticket.attempt, ticket.token,
        ).rowsWritten > 0 ? 'parked' : 'fenced';
      }
      return sql.exec(
        `UPDATE task_jobs SET status = 'queued', lease_token = NULL, lease_until = NULL, due_at = ?, deferrals = deferrals + 1,
           rounds = rounds + ?, cost_usd = cost_usd + ?, updated_at = ? WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?`,
        dueAt, spend.rounds, spend.costUsd, now, ticket.jobId, ticket.attempt, ticket.token,
      ).rowsWritten > 0 ? 'deferred' : 'fenced';
    },
    // Attempts whose worker stopped calling in. Each lost attempt counts as a crash: the job goes back to the queue to resume
    // from its last checkpoint, or, after TASK_MAX_CRASHES, is parked for the owner to hear about. Past its deadline a job
    // parks whatever the count.
    // `busy` names jobs whose tool call the brain is running now: their worker is waiting on it, not lost.
    lapse(busy: ReadonlySet<string> = new Set()): readonly Readonly<{ id: string; parked: boolean }>[] {
      const now = deps.now();
      // A busy job past its deadline ends too: its call then finds the attempt gone and is fenced.
      const lapsed = sql.exec<LostAttempt>(
        "SELECT id, crashes, deadline_at, inflight_json FROM task_jobs WHERE status = 'running' AND lease_until < ?", now,
      ).toArray().filter(({ id, deadline_at }) => !busy.has(id) || now >= deadline_at);
      return lapsed.map((row) => ({ id: row.id, parked: endAttempt(row, now) }));
    },
    // The attempt's own worker came back while an earlier invocation of it may still be served (a re-fired alarm). The
    // attempt ends as if lost, so every later call from either invocation is fenced and a new attempt resumes from the
    // checkpoint; a step already recorded in flight parks it.
    abandon(ticket: TaskTicket): boolean | Fenced {
      const row = sql.exec<LostAttempt>(
        "SELECT id, crashes, deadline_at, inflight_json FROM task_jobs WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?",
        ticket.jobId, ticket.attempt, ticket.token,
      ).toArray()[0];
      return row ? endAttempt(row, deps.now()) : 'fenced';
    },
    // A job the brain itself parks (a retry whose promised time came, an effect that cannot be replayed, a changed brief).
    park,
    // The attempt reached a step only the owner can approve, and its card is raised: the job leaves its lease and its running
    // slot and waits, with the step in its checkpoint, until the decision or its deadline (due_at). The step never started, so
    // nothing is in flight. Only the attempt holding the lease moves it.
    await(ticket: TaskTicket, step: AskedStep): boolean {
      const row = current(ticket);
      if (!row) return false;
      const now = deps.now();
      return sql.exec(
        `UPDATE task_jobs SET status = 'awaiting_owner', lease_token = NULL, lease_until = NULL, inflight_json = NULL, due_at = deadline_at, checkpoint_json = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND attempt = ? AND lease_token = ?`,
        JSON.stringify({ ...jobCheckpoint(row), asked: step }), now, ticket.jobId, ticket.attempt, ticket.token,
      ).rowsWritten > 0;
    },
    // The job waiting on card `approvalId`, if any.
    asking: (approvalId: string): JobRow | null => sql.exec<JobRow>(
      "SELECT * FROM task_jobs WHERE status = 'awaiting_owner' AND json_extract(checkpoint_json, '$.asked.approval_id') = ?", approvalId,
    ).toArray()[0] ?? null,
    awaiting: (): readonly JobRow[] => sql.exec<JobRow>("SELECT * FROM task_jobs WHERE status = 'awaiting_owner' ORDER BY created_at").toArray(),
    // The card the job waits on was decided: the job queues for its next attempt, due now, which runs an approved step under
    // its own scope and resumes from the checkpoint.
    resume(approvalId: string, decision: 'approved' | 'declined'): boolean {
      const row = this.asking(approvalId);
      if (!row) return false;
      const checkpoint = jobCheckpoint(row);
      const now = deps.now();
      return sql.exec(
        "UPDATE task_jobs SET status = 'queued', due_at = ?, checkpoint_json = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_owner'",
        now, JSON.stringify({ ...checkpoint, asked: { ...checkpoint.asked!, decision } }), now, row.id,
      ).rowsWritten > 0;
    },
    // The owner answered a question the task asked (an owner question card, not an approval): the answer joins the job as
    // the owner's own steer and a job that waited for it queues now, so its next attempt continues the same run from its
    // checkpoint with the answer. A job that is no longer steerable keeps its state.
    answered(id: string, questionId: string, text: string): 'resumed' | 'steered' | 'closed' {
      const row = get(id);
      if (!row || !STEERABLE.includes(row.status)) return 'closed';
      const now = deps.now();
      const checkpoint = jobCheckpoint(row);
      const steer: Steer = { key: `answer:${questionId}`, text, mode: 'interrupt', at: now, owner_approved: true };
      const steers = (checkpoint.steers ?? []).some(known => known.key === steer.key) ? checkpoint.steers! : [...(checkpoint.steers ?? []), steer];
      if (row.status !== 'awaiting_owner') { sql.exec('UPDATE task_jobs SET checkpoint_json = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...checkpoint, steers }), now, id); return 'steered'; }
      sql.exec("UPDATE task_jobs SET status = 'queued', due_at = ?, checkpoint_json = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_owner'",
        now, JSON.stringify({ ...checkpoint, steers }), now, id);
      return 'resumed';
    },
    // A task parked for a crash or a provider outage runs once more after `dueAt` before the owner hears it stopped: its last
    // attempt's checkpoint stays, so the retry resumes from it. Only once per job, and never one parked with an effect in doubt.
    retryParked(id: string, dueAt: number): boolean {
      return sql.exec(
        `UPDATE task_jobs SET status = 'queued', outcome = NULL, park_reason = NULL, crashes = 0, park_retries = park_retries + 1, due_at = ?, updated_at = ?
         WHERE id = ? AND status = 'reported' AND park_retries = 0 AND park_reason IN ('crashed', 'provider_unavailable') AND inflight_json IS NULL AND deadline_at > ?`,
        dueAt, deps.now(), id, dueAt,
      ).rowsWritten > 0;
    },
    // The owner is no longer admitted: running attempts (all, or job `id`'s) end without counting as a crash, and wait in the
    // queue until the owner is admitted again; one with an effect in flight parks, as a lost attempt would. Answers the ids.
    suspend(id?: string): readonly string[] {
      const now = deps.now();
      const running = sql.exec<Pick<JobRow, 'id' | 'inflight_json'>>(
        `SELECT id, inflight_json FROM task_jobs WHERE status = 'running'${id === undefined ? '' : ' AND id = ?'}`, ...(id === undefined ? [] : [id]),
      ).toArray();
      for (const row of running) {
        if (row.inflight_json !== null) park(row.id, 'uncertain_effect');
        else sql.exec("UPDATE task_jobs SET status = 'queued', lease_token = NULL, lease_until = NULL, due_at = ?, updated_at = ? WHERE id = ? AND status = 'running'", now, now, row.id);
      }
      return running.map((row) => row.id);
    },
    // The cancellation fence: the token is cleared in the same write that settles the job, so every later call from the
    // worker is fenced and a result that arrives late is discarded. A forget's cancel keeps the brief for the redaction that
    // follows it in the same call (forget below); the next trim drops the rest.
    cancel(id: string, reason: CancelReason): boolean {
      const now = deps.now();
      const row = get(id);
      if (!row || !OPEN.includes(row.status)) return false;
      return sql.exec(
        `UPDATE task_jobs SET status = 'cancelled', cancel_reason = ?, lease_token = NULL, lease_until = NULL, due_at = NULL, brief_json = ?, checkpoint_json = NULL, result_json = NULL, settled_at = ?, updated_at = ?
         WHERE id = ? AND status IN (${placeholders(OPEN)})`, reason, reason === 'forgotten' ? row.brief_json : settledBrief(row), now, now, id, ...OPEN,
      ).rowsWritten > 0;
    },
    // A reported job that the owner heard about. Parked jobs settle as parked; the rest as applied. The checkpoint, which
    // only a resumed attempt needs, the result, which only the apply turn reads, and the brief's text are dropped once the
    // job is settled: they hold what the owner and the worker wrote and read, and a settled row is kept for the console and
    // audit.
    settle(id: string): boolean {
      const now = deps.now();
      const row = get(id);
      if (row?.status !== 'reported') return false;
      return sql.exec(
        `UPDATE task_jobs SET status = CASE WHEN park_reason IS NULL THEN 'applied' ELSE 'parked' END, due_at = NULL, brief_json = ?, checkpoint_json = NULL, result_json = NULL, settled_at = ?, updated_at = ?
         WHERE id = ? AND status = 'reported'`, settledBrief(row), now, now, id,
      ).rowsWritten > 0;
    },
    // Runs as the commit of a progress note's delivery: a job that stopped running since writes no row, and the throw rolls
    // the queued note back with it.
    noteSent(id: string): void {
      if (sql.exec("UPDATE task_jobs SET notes_sent = notes_sent + 1, last_note_at = ?, updated_at = ? WHERE id = ? AND status = 'running'", deps.now(), deps.now(), id).rowsWritten === 0) throw new ClosedRunError();
    },
    open: (): readonly JobRow[] => sql.exec<JobRow>(`SELECT * FROM task_jobs WHERE status IN (${placeholders(OPEN)}) ORDER BY created_at`, ...OPEN).toArray(),
    running: (): readonly JobRow[] => sql.exec<JobRow>("SELECT * FROM task_jobs WHERE status = 'running' ORDER BY created_at").toArray(),
    // The owner's task slots. A machine job never takes one: the owner did not start it, and must never wait behind it.
    runningTasks: (): number => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM task_jobs WHERE status = 'running' AND kind = 'task' AND NOT ${MACHINE_ROW}`).toArray()[0]?.n ?? 0,
    runningMachine: (): number => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM task_jobs WHERE status = 'running' AND ${MACHINE_ROW}`).toArray()[0]?.n ?? 0,
    // The open machine job of a job and scope, if any.
    openMachine: (job: MachineJob, scope: string): JobRow | null => sql.exec<JobRow>(
      `SELECT * FROM task_jobs WHERE origin = ? AND status IN (${placeholders(OPEN)}) AND json_extract(brief_json, '$.machine.scope') = ? ORDER BY created_at LIMIT 1`,
      `${MACHINE_ORIGIN}${job}`, ...OPEN, scope,
    ).toArray()[0] ?? null,
    // When the latest machine job of a job was written, open or settled. A settled row's brief is cut down, so this goes by
    // origin alone.
    lastMachine: (job: MachineJob): number | null => sql.exec<{ at: number | null }>(
      'SELECT MAX(created_at) AS at FROM task_jobs WHERE origin = ?', `${MACHINE_ORIGIN}${job}`,
    ).toArray()[0]?.at ?? null,
    // The owner turned a machine job off: its open jobs are cancelled. Answers the ids, for their workers to be fenced.
    cancelMachine(job: MachineJob): readonly string[] {
      return sql.exec<{ id: string }>(`SELECT id FROM task_jobs WHERE origin = ? AND status IN (${placeholders(OPEN)})`, `${MACHINE_ORIGIN}${job}`, ...OPEN)
        .toArray().filter(row => this.cancel(row.id, 'owner')).map(row => row.id);
    },
    // An approved action's replay holds no task or machine slot; one runs at a time.
    replaying: (): boolean => sql.exec("SELECT 1 FROM task_jobs WHERE status = 'running' AND kind = 'approval_replay' LIMIT 1").toArray().length > 0,
    // Work the brain owes now: queued attempts whose time came, reported jobs not yet applied, and asks past their deadline.
    due: (): readonly JobRow[] => sql.exec<JobRow>(
      "SELECT * FROM task_jobs WHERE status IN ('queued', 'reported', 'awaiting_owner') AND due_at <= ? ORDER BY due_at, created_at", deps.now(),
    ).toArray(),
    // Intent before a report's apply turn, which holds the owner's tools: a reported row still carrying it was lost partway
    // through that turn (applyInterrupted), and the lane does not run the turn again.
    beginApply(id: string): boolean {
      return sql.exec("UPDATE task_jobs SET inflight_json = ? WHERE id = ? AND status = 'reported'", JSON.stringify({ turn: 'task_report', at: deps.now() }), id).rowsWritten > 0;
    },
    // An apply turn that ended in this pass without a reply (closed partway) left no turn in flight.
    endApply(id: string): boolean {
      return sql.exec("UPDATE task_jobs SET inflight_json = NULL WHERE id = ? AND status = 'reported'", id).rowsWritten > 0;
    },
    // An apply that could not run (no model to write the report) waits like a deferred attempt; it failed in this pass, so it
    // left no turn in flight. updated_at keeps the time the job was reported, which bounds how long its apply is retried.
    postpone(id: string, dueAt: number): boolean {
      return sql.exec("UPDATE task_jobs SET due_at = ?, deferrals = deferrals + 1, inflight_json = NULL WHERE id = ? AND status = 'reported'", dueAt, id).rowsWritten > 0;
    },
    // A report the lane holds back looks again at `at`. Not a deferral: nothing failed, and updated_at keeps the report time.
    hold(id: string, at: number): boolean {
      return sql.exec("UPDATE task_jobs SET due_at = ? WHERE id = ? AND status = 'reported'", at, id).rowsWritten > 0;
    },
    // A queued job written to start later starts at `at` instead, when that is sooner.
    bringForward(id: string, at: number): boolean {
      return sql.exec("UPDATE task_jobs SET due_at = ? WHERE id = ? AND status = 'queued' AND attempt = 0 AND due_at > ?", at, id, at).rowsWritten > 0;
    },
    // The next moment the brain has something to do: a queued job's due time, a running attempt's lease end, or now for a report.
    // While every task slot is taken, a queued task waits for a report rather than its due time. A job in `busy` has a call
    // running in the brain, which renews its lease when it returns; until then its lapsed lease is looked at again a lease
    // from now, not at once, so a long step does not keep the alarm firing.
    // machineFull holds queued machine jobs the same way, behind MACHINE_MAX_RUNNING; replayRunning holds a queued replay
    // while another replay runs.
    nextDue(slotsFull = false, busy: ReadonlySet<string> = new Set(), machineFull = false, replayRunning = false): number | null {
      const held = [...busy];
      const row = sql.exec<{ next: number | null }>(
        `SELECT MIN(CASE WHEN status = 'running' AND id IN (${placeholders(held)}) THEN MAX(lease_until, ?) WHEN status = 'running' THEN lease_until ELSE due_at END) AS next
         FROM task_jobs WHERE status IN (${placeholders(OPEN)}) AND NOT (? AND status = 'queued' AND kind = 'task' AND NOT ${MACHINE_ROW}) AND NOT (? AND status = 'queued' AND ${MACHINE_ROW})
           AND NOT (? AND status = 'queued' AND kind = 'approval_replay')`,
        ...held, deps.now() + TASK_LEASE_MS, ...OPEN, slotsFull ? 1 : 0, machineFull ? 1 : 0, replayRunning ? 1 : 0,
      ).toArray()[0];
      return row?.next ?? null;
    },
    // Owner forget: open jobs whose brief, progress or result carries a forgotten text are cancelled, since their worker holds
    // a copy; then the text leaves the brief, progress and result of every row. Only after the cancel, so no open job is ever
    // rewritten under its worker. A settled copy the literal redaction cannot rewrite (an escape that spells the text, a key)
    // is dropped from the row: a settled row needs none of it. Answers the jobs cancelled, for the caller to fence, and how
    // many copies remain, counting each running task.
    forget(texts: readonly string[]): Readonly<{ cancelled: readonly string[]; remaining: number }> {
      const topics = forgetTopics(texts);
      if (!topics.length) return { cancelled: [], remaining: 0 };
      const holds = carriesAny(topics);
      const cancelled = copies(sql).filter(row => OPEN.includes(row.status) && columns(row).some(holds) && this.cancel(row.id, 'forgotten')).map(row => row.id);
      const redact = (text: string) => topics.reduce((value, topic) => replaceLiteralText(value, topic, FORGOTTEN), text);
      const rewrite = (value: string) => {
        let parsed: unknown;
        try { parsed = JSON.parse(value); } catch { return redact(value); }
        return JSON.stringify(parsed, (_key, leaf: unknown) => (typeof leaf === 'string' ? redact(leaf) : leaf));
      };
      for (const row of copies(sql)) {
        for (const column of ['brief_json', 'checkpoint_json', 'result_json'] as const) {
          const value = row[column];
          if (!holds(value)) continue;
          const next = rewrite(value!);
          const kept = holds(next) && !OPEN.includes(row.status) ? (column === 'brief_json' ? '{}' : null) : next;
          sql.exec(`UPDATE task_jobs SET ${column} = ? WHERE id = ?`, kept, row.id);
        }
      }
      // A running worker may hold the text in memory without any row showing it, so each running task counts as a copy
      // until it stops: the topic stays held, and the brain refuses a checkpoint that would write it back.
      const unseen = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM task_jobs WHERE status = 'running' AND kind = 'task'").toArray()[0]?.n ?? 0;
      const remaining = copies(sql).reduce((count, row) => count + columns(row).filter(holds).length, unseen);
      return { cancelled, remaining };
    },
    // TTL sweep: a settled row still holding its whole brief (a forget's cancel, a row settled before briefs were dropped)
    // keeps only what a settled row keeps; the owner's settled rows past the newest TASK_SETTLED_KEPT leave the table, and
    // machine rows past their own: into the history archive when it is on, deleted when it is off.
    trim(): number {
      const whole = sql.exec<Pick<JobRow, 'id' | 'kind' | 'brief_json'>>(
        `SELECT id, kind, brief_json FROM task_jobs WHERE ${SETTLED}
           AND (NOT json_valid(brief_json) OR json_type(brief_json, '$.goal') IS NOT NULL OR (kind = 'retry_turn' AND json_extract(brief_json, '$.text') <> '')
             OR (kind = 'approval_replay' AND json_type(brief_json, '$.args') IS NOT NULL))`,
      ).toArray();
      for (const row of whole) sql.exec('UPDATE task_jobs SET brief_json = ? WHERE id = ?', settledBrief(row), row.id);
      const ownerPast = `${SETTLED} AND NOT ${MACHINE_ROW}
           AND id NOT IN (SELECT id FROM task_jobs WHERE ${SETTLED} AND NOT ${MACHINE_ROW} ORDER BY settled_at DESC LIMIT ?)`;
      const machinePast = `${SETTLED} AND ${MACHINE_ROW} AND settled_at < ?
           AND id NOT IN (SELECT id FROM task_jobs WHERE ${SETTLED} AND ${MACHINE_ROW} ORDER BY settled_at DESC LIMIT ?)`;
      const archive = deps.archive;
      if (archive === undefined || archive.mode === 'off') {
        const owner = sql.exec(`DELETE FROM task_jobs WHERE ${ownerPast}`, TASK_SETTLED_KEPT).rowsWritten;
        return owner + sql.exec(`DELETE FROM task_jobs WHERE ${machinePast}`, deps.now() - MACHINE_SETTLED_KEPT_MS, MACHINE_SETTLED_KEPT).rowsWritten;
      }
      const ids = (where: string, ...params: SqlStorageValue[]) => sql.exec<{ id: string }>(`SELECT id FROM task_jobs WHERE ${where}`, ...params).toArray().map(row => row.id);
      return archive.retire('task_jobs', ids(ownerPast, TASK_SETTLED_KEPT))
        + archive.retire('task_jobs', ids(machinePast, deps.now() - MACHINE_SETTLED_KEPT_MS, MACHINE_SETTLED_KEPT));
    },
  };
};
export type JobBook = ReturnType<typeof jobBook>;
// Whether this storage has a job book, asked without opening one (which creates the table).
export const jobsKept = (sql: Sql): boolean =>
  sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_jobs'").toArray().length > 0;
// Whether any of these values carries one of the texts, by the forget store's own predicate: what a job is written from is
// held to the same reading the purge cleans by.
export const carriesForgotten = (texts: readonly string[], values: readonly (string | null)[]): boolean => {
  const topics = forgetTopics(texts);
  return topics.length > 0 && values.some(carriesAny(topics));
};

// Whether a forget of these texts would change the job book, asked without opening one: the forget tool counts a task that
// carries the text as memory it touched.
export const jobsCarry = (sql: Sql, texts: readonly string[]): boolean => {
  const topics = forgetTopics(texts);
  return topics.length > 0 && jobsKept(sql) && copies(sql).some(row => columns(row).some(carriesAny(topics)));
};

// The forget purge job's store for task jobs (memory/forget-purge.ts). One transaction cancels the open jobs that carry a text,
// fences their attempts and withdraws their errands' cards (cancelled), and redacts every row; a fence that throws rolls it
// all back, so the job's retry cancels and fences again. Storage with no job book has nothing to clean and gets none made.
// storedOutputs empties the running attempts' stored large reads, which live in memory and are not searched for the texts.
export const taskJobsForgetStore = (deps: Readonly<{ sql: Sql; transaction: <T>(work: () => T) => T; book: () => JobBook; cancelled: (id: string) => void; storedOutputs?: () => void }>): ForgetStore => ({
  name: 'task_jobs',
  run: (texts) => (deps.storedOutputs?.(), !jobsKept(deps.sql) ? 0 : deps.transaction(() => {
    const { cancelled, remaining } = deps.book().forget(texts);
    for (const id of cancelled) deps.cancelled(id);
    return remaining;
  })),
});

export const taskBrief = (row: JobRow): TaskBrief => JSON.parse(row.brief_json) as TaskBrief;
export const retryBrief = (row: JobRow): RetryBrief => JSON.parse(row.brief_json) as RetryBrief;
export const replayBrief = (row: JobRow): ReplayBrief => JSON.parse(row.brief_json) as ReplayBrief;
export const replayOutcome = (row: JobRow): ReplayOutcome | null => row.result_json === null ? null : JSON.parse(row.result_json) as ReplayOutcome;
// The job's outcome column for a replay: a refusal before the tool ran is a blocked job; an unknown outcome is a failed one,
// and the card keeps the replay's own word for it.
const REPLAY_JOB_OUTCOME = { done: 'done', rejected: 'blocked', failed: 'failed', uncertain: 'failed' } as const satisfies Record<ReplayOutcome['status'], JobOutcome>;
// The key an approval's replay job is written under: one job per card, whatever decides it how often.
export const replayKey = (approvalId: string): string => `approval:${approvalId}`;
// What an earlier attempt found, reported when the attempt that was to add a change ended with nothing of its own.
const STEER_NAMED = 200;
const notDone = (result: TaskResult, steers: readonly Steer[]): TaskResult => ({
  ...result, status: result.status === 'done' ? 'partial' : result.status,
  left: [...result.left, ...steers.map(steer => `The change "${steer.text.length > STEER_NAMED ? `${steer.text.slice(0, STEER_NAMED)}…` : steer.text}" came too late for this task and was not done.`)],
});
const fromDraft = (draft: TaskResult): TaskResult => ({ ...draft, status: draft.status === 'done' ? 'partial' : draft.status, left: [...draft.left, 'A change made after it first finished was not done.'] });
export const jobCheckpoint = (row: JobRow): Checkpoint => row.checkpoint_json === null ? { turns: [] } : JSON.parse(row.checkpoint_json) as Checkpoint;
// A reported row's intent is its apply turn's (a worker's in-flight step, kept on a parked row, names a tool instead).
export const applyInterrupted = (row: Pick<JobRow, 'status' | 'inflight_json'>): boolean =>
  row.status === 'reported' && row.inflight_json !== null && (JSON.parse(row.inflight_json) as { turn?: unknown }).turn === 'task_report';
export const jobResult = (row: JobRow): TaskResult | null => row.result_json === null ? null : JSON.parse(row.result_json) as TaskResult;
