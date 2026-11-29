import { ClosedRunError, type RunEffectScope } from '../channels/run-effect-scope';
import { lifeSummary, type LifeModel } from '../memory/life-model';
import { runContextText, type InventoryLine } from '../prompt/run-context';
import { seedBaseline, zonedMinute, type BaselineTimes, type LoopJob, type LoopJobs } from './loop-jobs';
import type { InboxPort, OutboxPort, ToldTodayPort } from './loop-ports';
import { readOutcome, type RunOutcome, type Timer } from './outcome';
import type { RunLease } from './run-lease';

// ONE_LOOP: one alarm pass of the brain's timed runs. Each due job is one plain loop run over the same context every run
// gets (prompt/run-context.ts); the model's outcome decides what happens. Code keeps only fences: one run at a time (the
// lease), the owner's own quiet hours (a message held until they end, never dropped), and a loop breaker on timers.

export const INBOX_PAGE = 50;
// A timer the model sets runs no sooner than this: the breaker that keeps a run from re-waking itself in a tight loop.
export const MIN_TIMER_MS = 5 * 60_000;

export type OneLoopDeps = Readonly<{
  jobs: LoopJobs; lease: RunLease; inbox: InboxPort; told: ToldTodayPort; outbox: OutboxPort; life: LifeModel;
  now: () => number; zone: () => string; baseline?: () => BaselineTimes;
  localNow: (at: number) => string;
  goals: () => string; notes: () => string;
  standingFacts: () => Promise<readonly string[]>;
  inventory: () => readonly InventoryLine[];
  // The owner's own quiet hours: the epoch ms they end, or null when it is not quiet now.
  quietUntil: () => number | null;
  run: (trace: string, text: string, scope: RunEffectScope) => Promise<string>;
  record: (row: OutcomeRow) => void;
  newId: () => string;
  runMs?: number;
}>;
export type OutcomeRow = Readonly<{ trace: string; job: string; at: number; outcome: RunOutcome['outcome'] | 'held_quiet' | 'fenced' | 'failed'; reason: string | null; facts: number }>;
export type PassResult = Readonly<{ ran: number; fenced: number; failed: number; next: number | null }>;

const epochOf = (local: string, zone: string) => zonedMinute(local.slice(0, 10), Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16)), zone);

const applyTimers = (deps: OneLoopDeps, timers: readonly Timer[] | undefined, trace: string) => {
  const floor = deps.now() + MIN_TIMER_MS;
  for (const [index, timer] of (timers ?? []).entries()) {
    if (timer.op === 'skip') { deps.jobs.skip(timer.id, timer.reason, 'model'); continue; }
    const at = Math.max(floor, epochOf(timer.at, deps.zone()));
    if (timer.op === 'move') deps.jobs.move(timer.id, at, 'model');
    else deps.jobs.arm({ id: `follow_up:${trace}:${index}`, kind: 'follow_up', due_at: at, note: timer.note, set_by: 'model' });
  }
};

export const runJob = async (deps: OneLoopDeps, job: LoopJob): Promise<OutcomeRow['outcome']> => {
  const trace = `loop_${deps.newId()}`;
  const got = deps.lease.acquire('wake', trace);
  if (!got.ok) { deps.jobs.postpone(job.id, deps.now() + 60_000); return 'fenced'; }
  const facts = await deps.inbox.since(deps.lease.cursor(), INBOX_PAGE);
  const cursor = facts.facts.at(-1)?.id ?? deps.lease.cursor();
  const at = deps.now(), zone = deps.zone();
  const text = runContextText({
    now: at, zone, localNow: deps.localNow(at), why: job.note,
    goals: deps.goals(), notes: deps.notes(), lifeSummary: lifeSummary(deps.life),
    told: await deps.told.today(zone, at), facts: facts.facts, moreFacts: facts.next !== null,
    timers: deps.jobs.upcoming().filter(other => other.id !== job.id), standingFacts: await deps.standingFacts(), inventory: deps.inventory(),
  });
  const row = (outcome: OutcomeRow['outcome'], reason: string | null): OutcomeRow => ({ trace, job: job.id, at, outcome, reason, facts: facts.facts.length });
  let reply: string;
  try {
    reply = await deps.run(trace, text, deps.lease.scope(trace, at + (deps.runMs ?? 4 * 60_000)));
  } catch (error) {
    // Fenced by the owner's message: the job runs again shortly and the facts it was shown are read again.
    if (error instanceof ClosedRunError) {
      deps.lease.release(trace);
      deps.jobs.postpone(job.id, deps.now() + 60_000);
      deps.record(row('fenced', null));
      return 'fenced';
    }
    deps.lease.release(trace);
    deps.jobs.fail(job.id, error instanceof Error ? error.name : 'failed');
    deps.record(row('failed', error instanceof Error ? error.name : null));
    return 'failed';
  }
  const { outcome, words } = readOutcome(reply);
  applyTimers(deps, outcome.timers, trace);
  let settled: OutcomeRow = row(outcome.outcome, outcome.outcome === 'silent' ? outcome.reason : outcome.outcome === 'defer' ? outcome.note : null);
  if (outcome.outcome === 'defer') {
    deps.jobs.arm({ id: `defer:${trace}`, kind: 'defer', due_at: Math.max(deps.now() + MIN_TIMER_MS, epochOf(outcome.until, zone)), note: outcome.note, set_by: 'model' });
  } else if (outcome.outcome === 'speak') {
    const quietEnds = deps.quietUntil();
    if (quietEnds !== null) {
      deps.jobs.arm({ id: `defer:${trace}`, kind: 'defer', due_at: quietEnds, note: `Held for the owner's quiet hours. You had decided to say: ${words}`, set_by: 'owner' });
      settled = row('held_quiet', 'quiet hours');
    } else {
      await deps.outbox.speak({ words, idempotencyKey: `loop:${job.id}:${job.attempts}`, runId: trace });
    }
  }
  deps.jobs.complete(job.id, settled.reason ?? undefined);
  deps.lease.release(trace, cursor);
  deps.record(settled);
  return settled.outcome;
};

export const oneLoopPass = async (deps: OneLoopDeps): Promise<PassResult> => {
  const now = deps.now();
  seedBaseline(deps.jobs, now, deps.zone(), deps.baseline?.());
  let ran = 0, fenced = 0, failed = 0;
  for (const job of deps.jobs.claimDue()) {
    const result = await runJob(deps, job);
    if (result === 'fenced') fenced += 1; else if (result === 'failed') failed += 1; else ran += 1;
  }
  return { ran, fenced, failed, next: deps.jobs.nextDue() };
};

