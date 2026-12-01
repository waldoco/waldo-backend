import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { loopBook } from '../src/channels/loops';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, seedLoop, syncLoopDue, type OneLoopDeps } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { ensureSchema } from '../src/tracer/schema';
import { nothingToSend } from './helpers/run-end';

// An open loop's due time is a fact: the loop book's due moment wakes one run that reads it, and the model judges what to do.
const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 9 * 60, ZONE);
const AT_2PM = zonedMinute('2026-11-30', 14 * 60, ZONE);
let seq = 0;

const harness = (state: DurableObjectState, now: { t: number }) => {
  ensureSchema(state.storage);
  const sql = state.storage.sql, prompts: string[] = [];
  const scheduler = new Scheduler(sql, state.storage, { ...productionDeps(), now: () => now.t });
  const jobs = loopJobs(sql, scheduler, () => now.t);
  const book = loopBook(sql, { newId: () => String((seq += 1)), now: () => now.t });
  const deps: OneLoopDeps = {
    jobs, lease: runLease(sql, () => now.t), inbox: memoryInbox(), told: memoryToldToday(), outbox: memoryOutbox(),
    life: { summary: () => '', goals: () => '' }, now: () => now.t, zone: () => ZONE, localNow: () => '2026-11-30T14:00', notes: () => '',
    standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
    run: async (_trace, text) => { prompts.push(text); return nothingToSend(); }, record: () => {}, newId: () => `r${(seq += 1)}`,
    openLoops: () => book.list(),
  };
  const dueRows = () => sql.exec<{ id: string; due_at: number }>("SELECT id, due_at FROM schedule WHERE kind = 'loop_run' AND id LIKE 'loop_due:%' ORDER BY id").toArray();
  return { sql, jobs, book, deps, prompts, dueRows };
};

describe('an open loop with a due time', () => {
  it('wakes one run at its due time, and the run reads the loop\'s due moment as a fact', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('loop-due-wake')), async (_i, state) => {
      const now = { t: T0 }, h = harness(state, now);
      const loop = h.book.open({ title: 'Send Priya the deck', due: '2026-11-30T14:00' });
      await syncLoopDue(h.deps);
      expect(h.dueRows()).toEqual([{ id: `loop_due:${loop.id}@2026-11-30T14:00`, due_at: AT_2PM }]);
      now.t = AT_2PM;
      expect(await runLoopTimer(h.deps, `loop_due:${loop.id}@2026-11-30T14:00`)).toBe('silent');
      expect(h.prompts[0]).toContain(`Open loop ${loop.id} is due now`);
      expect(h.prompts[0]).toContain('Send Priya the deck');
    });
  });

  it('re-dating moves its wake, closing cancels it, and a second sync writes nothing new', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('loop-due-move')), async (_i, state) => {
      const now = { t: T0 }, h = harness(state, now);
      const loop = h.book.open({ title: 'Renew the passport', due: '2026-11-30T14:00' });
      await syncLoopDue(h.deps);
      h.sql.exec('UPDATE loops SET due = ? WHERE id = ?', '2026-11-30T16:30', loop.id);
      await syncLoopDue(h.deps);
      await syncLoopDue(h.deps);
      expect(h.dueRows()).toEqual([{ id: `loop_due:${loop.id}@2026-11-30T16:30`, due_at: zonedMinute('2026-11-30', 16 * 60 + 30, ZONE) }]);
      expect(h.jobs.get(`loop_due:${loop.id}@2026-11-30T14:00`)).toMatchObject({ status: 'skipped' });
      h.book.close(loop.id, 'done');
      await syncLoopDue(h.deps);
      expect(h.dueRows()).toEqual([]);
    });
  });

  it('a wake whose loop closed before any sync is skipped when it fires, not run', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('loop-due-closed')), async (_i, state) => {
      const now = { t: T0 }, h = harness(state, now);
      const loop = h.book.open({ title: 'Call the bank', due: '2026-11-30T14:00' });
      await syncLoopDue(h.deps);
      h.book.close(loop.id, 'done');
      now.t = AT_2PM;
      expect(await runLoopTimer(h.deps, `loop_due:${loop.id}@2026-11-30T14:00`)).toBeNull();
      expect(h.prompts).toEqual([]);
      expect(h.jobs.get(`loop_due:${loop.id}@2026-11-30T14:00`)).toMatchObject({ status: 'skipped' });
    });
  });

  it('the seed pass arms wakes for loops that already exist, once; a date-only due wakes at the Brief; one long past is left', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('loop-due-seed')), async (_i, state) => {
      const now = { t: T0 }, h = harness(state, now);
      const later = h.book.open({ title: 'File the expenses', due: '2026-12-01' });
      h.book.open({ title: 'An old one', due: '2026-11-20T10:00' });
      h.book.open({ title: 'No due time', due: null });
      await seedLoop(h.deps);
      await seedLoop(h.deps);
      expect(h.dueRows()).toEqual([{ id: `loop_due:${later.id}@2026-12-01`, due_at: zonedMinute('2026-12-01', 7 * 60 + 30, ZONE) }]);
    });
  });

  it('the loop book says when it changes, so the owner object can move the wake', () => {
    let changes = 0;
    const calls: string[] = [];
    const sql = { exec: (query: string) => { calls.push(query); return { toArray: () => (query.startsWith('UPDATE loops SET status') ? [{ id: 'o1' }] : []), one: () => ({ n: 0 }) }; } } as never;
    const book = loopBook(sql, { newId: () => '1', now: () => T0, changed: () => { changes += 1; } });
    book.open({ title: 'Book the flight', due: '2026-12-02T10:00' });
    book.close('o1', 'done');
    expect(changes).toBe(2);
  });
});
