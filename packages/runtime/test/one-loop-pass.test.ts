import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ClosedRunError } from '../src/channels/run-effect-scope';
import { lifeModel } from '../src/memory/life-model';
import { loopJobs, seedBaseline, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { oneLoopPass, type OneLoopDeps, type OutcomeRow } from '../src/tasks/one-loop';
import { readOutcome } from '../src/tasks/outcome';
import { runLease } from '../src/tasks/run-lease';

const inObject = <T>(name: string, work: (sql: SqlStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => work(state.storage.sql));
const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);

const harness = (sql: SqlStorage, reply: (text: string) => string | Promise<string>, over: Partial<OneLoopDeps> = {}) => {
  const clock = { now: T0 };
  const rows: OutcomeRow[] = [], prompts: string[] = [];
  const outbox = memoryOutbox(), inbox = memoryInbox(), told = memoryToldToday();
  let id = 0;
  const deps: OneLoopDeps = {
    jobs: loopJobs(sql, () => clock.now), lease: runLease(sql, () => clock.now), inbox, told, outbox, life: lifeModel(sql),
    now: () => clock.now, zone: () => ZONE, localNow: () => '2026-11-30T07:30', goals: () => '- ship the rebuild', notes: () => '',
    standingFacts: async () => ['Not night.'], inventory: () => [{ what: 'mail', count: null, read_with: 'search_mail' }],
    quietUntil: () => null, run: async (_t, text) => { prompts.push(text); return reply(text); }, record: row => { rows.push(row); }, newId: () => String(++id),
    ...over,
  };
  return { deps, clock, rows, prompts, outbox, inbox, told };
};

describe('outcome line', () => {
  it('reads each outcome and treats a bad line as silent, never speech', () => {
    expect(readOutcome('Hi there\n{"outcome":"speak"}')).toEqual({ outcome: { outcome: 'speak' }, words: 'Hi there' });
    expect(readOutcome('{"outcome":"defer","until":"2026-11-30T18:00","note":"after work"}').outcome.outcome).toBe('defer');
    expect(readOutcome('Hello owner').outcome).toMatchObject({ outcome: 'silent' });
    expect(readOutcome('\n{"outcome":"speak"}').outcome.outcome).toBe('silent');
  });
});

describe('run lease', () => {
  it('lets one run hold it, and an owner message fences a wake at its next admit', async () => {
    await inObject('lease-1', sql => {
      let now = 1_000;
      const lease = runLease(sql, () => now);
      expect(lease.acquire('wake', 'w1')).toEqual({ ok: true, runId: 'w1' });
      const scope = lease.scope('w1', now + 60_000);
      scope.admit();
      expect(lease.acquire('wake', 'w2')).toEqual({ ok: false, held: 'wake', fenced: false });
      expect(lease.acquire('owner', 'o1')).toEqual({ ok: false, held: 'wake', fenced: true });
      expect(() => scope.admit()).toThrow(ClosedRunError);
      lease.release('w1');
      expect(lease.acquire('owner', 'o1').ok).toBe(true);
      now += 6 * 60_000;
      expect(lease.acquire('wake', 'w3').ok).toBe(true);
    });
  });
});

describe('loop jobs', () => {
  it('seeds the baseline once per day, keeps a skip, and reclaims a job whose pass died', async () => {
    await inObject('jobs-1', sql => {
      let now = T0;
      const jobs = loopJobs(sql, () => now);
      seedBaseline(jobs, now, ZONE);
      expect(jobs.skip('baseline:close:2026-11-30', 'owner is travelling', 'model')).toBe(true);
      seedBaseline(jobs, now, ZONE);
      expect(jobs.get('baseline:close:2026-11-30')!.status).toBe('skipped');
      expect(jobs.get('baseline:brief:2026-11-30')!.due_at).toBe(zonedMinute('2026-11-30', 450, ZONE));
      now = zonedMinute('2026-11-30', 451, ZONE);
      expect(jobs.claimDue().map(j => j.id)).toEqual(['baseline:brief:2026-11-30']);
      expect(jobs.claimDue()).toHaveLength(0);
      now += 11 * 60_000;
      expect(jobs.claimDue().map(j => j.attempts)).toEqual([2]);
      expect(jobs.complete('baseline:brief:2026-11-30')).toBe(true);
      expect(jobs.move('baseline:brief:2026-11-30', now, 'model')).toBe(false);
    });
  });
});

describe('one loop pass', () => {
  it('runs the Brief with every new fact, speaks, and moves the cursor', async () => {
    await inObject('pass-1', async sql => {
      const h = harness(sql, () => 'Morning. Two things today.\n{"outcome":"speak"}');
      h.inbox.push({ id: 'f1', at: T0, kind: 'mail', source: 'gmail', summary: 'Sam: offsite dates', read_with: 'read_mail' });
      h.inbox.push({ id: 'f2', at: T0, kind: 'health', source: 'health', summary: 'Last night\'s sleep landed' });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      const result = await oneLoopPass(h.deps);
      expect(result.ran).toBe(1);
      expect(h.prompts[0]).toContain('Sam: offsite dates');
      expect(h.prompts[0]).toContain('Last night\'s sleep landed');
      expect(h.outbox.sent.map(s => s.words)).toEqual(['Morning. Two things today.']);
      expect(h.deps.lease.cursor()).toBe('f2');
      expect(result.next).toBe(zonedMinute('2026-11-30', 13 * 60, ZONE));
    });
  });
  it('defers, sets follow-ups and skips a baseline as the model says', async () => {
    await inObject('pass-2', async sql => {
      const h = harness(sql, () => '{"outcome":"defer","until":"2026-11-30T18:00","note":"tell them after work","timers":[{"op":"skip","id":"baseline:check_in:2026-11-30","reason":"in a workshop"},{"op":"add","at":"2026-11-30T07:31","note":"check the flight"}]}');
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await oneLoopPass(h.deps);
      const upcoming = h.deps.jobs.upcoming();
      expect(upcoming.find(j => j.kind === 'defer')!.due_at).toBe(zonedMinute('2026-11-30', 18 * 60, ZONE));
      expect(h.deps.jobs.get('baseline:check_in:2026-11-30')!.status).toBe('skipped');
      // The breaker: a follow-up set for one minute from now runs no sooner than five.
      expect(upcoming.find(j => j.kind === 'follow_up')!.due_at).toBe(h.clock.now + 5 * 60_000);
      expect(h.outbox.sent).toHaveLength(0);
    });
  });
  it('holds speech for the owner\'s quiet hours instead of dropping it', async () => {
    await inObject('pass-3', async sql => {
      const quietEnd = zonedMinute('2026-11-30', 9 * 60, ZONE);
      const h = harness(sql, () => 'A thing\n{"outcome":"speak"}', { quietUntil: () => quietEnd });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await oneLoopPass(h.deps);
      expect(h.outbox.sent).toHaveLength(0);
      expect(h.rows[0]!.outcome).toBe('held_quiet');
      expect(h.deps.jobs.upcoming().find(j => j.kind === 'defer')).toMatchObject({ due_at: quietEnd });
    });
  });
  it('a fenced run puts its job back and leaves the cursor for the next run', async () => {
    await inObject('pass-4', async sql => {
      const h = harness(sql, () => { throw new ClosedRunError(); });
      h.inbox.push({ id: 'f1', at: T0, kind: 'mail', source: 'gmail', summary: 'x' });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      const result = await oneLoopPass(h.deps);
      expect(result.fenced).toBe(1);
      expect(h.deps.lease.cursor()).toBeNull();
      expect(h.deps.jobs.get('baseline:brief:2026-11-30')).toMatchObject({ status: 'armed', attempts: 0 });
    });
  });
  it('a model reply without an outcome line sends nothing', async () => {
    await inObject('pass-5', async sql => {
      const h = harness(sql, () => 'I think I will say hello');
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await oneLoopPass(h.deps);
      expect(h.outbox.sent).toHaveLength(0);
      expect(h.rows[0]!.outcome).toBe('silent');
    });
  });
});

describe('owner fence from ingress', () => {
  it('fences only a wake, and leaves a free lease free', async () => {
    await inObject('fence-1', sql => {
      const lease = runLease(sql, () => 1_000);
      expect(lease.fenceForOwner()).toBe(false);
      expect(lease.acquire('wake', 'w').ok).toBe(true);
      const scope = lease.scope('w', 60_000);
      expect(lease.fenceForOwner()).toBe(true);
      expect(() => scope.admit()).toThrow(ClosedRunError);
      lease.release('w');
      expect(lease.acquire('wake', 'w2').ok).toBe(true);
    });
  });
});
