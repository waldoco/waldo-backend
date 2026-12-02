import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { FACTS_MERGE_MS, loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, type OneLoopDeps } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { nothingToSend } from './helpers/run-end';

const inObject = <T>(name: string, work: (sql: SqlStorage, storage: DurableObjectStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql, state.storage); });
const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-12-02', 10 * 60, ZONE);
const HOUR = 3_600_000;

const harness = (sql: SqlStorage, storage: DurableObjectStorage, run: OneLoopDeps['run']) => {
  const clock = { now: T0 };
  const scheduler = new Scheduler(sql, storage, { ...productionDeps(), now: () => clock.now });
  const jobs = loopJobs(sql, scheduler, () => clock.now);
  let id = 0;
  const deps: OneLoopDeps = {
    jobs, lease: runLease(sql, () => clock.now), inbox: memoryInbox(), told: memoryToldToday(), outbox: memoryOutbox(),
    life: { summary: () => '', goals: () => '' }, now: () => clock.now, zone: () => ZONE, localNow: () => '2026-12-02T10:00', notes: () => '',
    standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null, run, record: () => undefined, newId: () => String(++id),
  };
  const pass = () => scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(deps, entry.payload_refs.id!); } });
  const row = (rowId: string) => sql.exec<{ status: string; due_at: number }>('SELECT status, due_at FROM schedule WHERE id = ?', rowId).toArray()[0] ?? null;
  return { clock, jobs, pass, row, scheduler, deps };
};

describe('a loop run that keeps failing', () => {
  it('is retried with growing waits and never paused for a day, so a new fact still wakes Waldo within the merge window', async () => {
    await inObject('loop-failure-1', async (sql, storage) => {
      let failing = true, runs = 0;
      const h = harness(sql, storage, async () => { runs += 1; if (failing) throw new Error('provider down'); return nothingToSend('read the facts'); });
      const facts = await h.jobs.factsArrived();
      const waits: number[] = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        h.clock.now = h.row(facts.id)!.due_at;
        await h.pass();
        const after = h.row(facts.id)!;
        expect(after.status).toBe('armed');
        waits.push(after.due_at - h.clock.now);
      }
      expect(runs).toBe(5);
      expect(waits.every((wait, index) => index === 0 || wait >= waits[index - 1]!)).toBe(true);
      expect(Math.max(...waits)).toBeLessThanOrEqual(HOUR);
      // The model is back. A fact that lands now is read within the merge window, not a day later.
      failing = false;
      const joined = await h.jobs.factsArrived();
      expect(joined.id).toBe(facts.id);
      expect(h.row(facts.id)!.due_at).toBeLessThanOrEqual(h.clock.now + FACTS_MERGE_MS);
      h.clock.now += FACTS_MERGE_MS;
      await h.pass();
      expect(runs).toBe(6);
      expect(h.jobs.get(facts.id)!.status).toBe('done');
    });
  });

  it('re-arms a facts run an older release left paused when a new fact arrives', async () => {
    await inObject('loop-failure-2', async (sql, storage) => {
      const h = harness(sql, storage, async () => nothingToSend('nothing new'));
      const facts = await h.jobs.factsArrived();
      sql.exec("UPDATE schedule SET status = 'quarantined', quarantined_until = ? WHERE id = ?", T0 + 24 * HOUR, facts.id);
      h.clock.now += 10 * 60_000;
      await h.jobs.factsArrived();
      expect(h.row(facts.id)).toMatchObject({ status: 'armed' });
      expect(h.row(facts.id)!.due_at).toBeLessThanOrEqual(h.clock.now + FACTS_MERGE_MS);
    });
  });

  it('places a facts run again when its schedule row is gone', async () => {
    await inObject('loop-failure-3', async (sql, storage) => {
      const h = harness(sql, storage, async () => nothingToSend('nothing new'));
      const facts = await h.jobs.factsArrived();
      sql.exec('DELETE FROM schedule WHERE id = ?', facts.id);
      await h.jobs.factsArrived();
      expect(h.row(facts.id)).toMatchObject({ status: 'armed' });
    });
  });
});

describe('the order due work runs in', () => {
  it('runs a due loop run ahead of other owner jobs, after a reminder due in the same pass', async () => {
    await inObject('loop-order-1', async (sql, storage) => {
      const fired: string[] = [];
      const h = harness(sql, storage, async () => { fired.push('loop_run'); return nothingToSend('ok'); });
      for (let n = 0; n < 9; n += 1) await h.scheduler.schedule({ id: `order:${n}`, kind: 'standing_order', occurrenceAt: T0 - 1_000, dueAt: T0 - 1_000, payloadRefs: { id: `order:${n}` } });
      await h.scheduler.schedule({ id: 'reminder:1', kind: 'reminder', occurrenceAt: T0 - 1_000, dueAt: T0 - 1_000, payloadRefs: { id: 'reminder:1' } });
      await h.jobs.arm({ id: 'follow_up:x:0', kind: 'follow_up', due_at: T0, note: 'check back', set_by: 'model' });
      await h.scheduler.dispatchDue({
        standing_order: async () => { fired.push('standing_order'); }, reminder: async () => { fired.push('reminder'); },
        loop_run: async entry => { await runLoopTimer(h.deps, entry.payload_refs.id!); },
      });
      expect(fired.slice(0, 2)).toEqual(['reminder', 'loop_run']);
    });
  });
});
