import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { toolNameSchema } from '@waldo/contracts';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { memoryInbox, memoryOutbox } from '../src/tasks/loop-ports';
import { runLoopTimer, seedLoop, type OneLoopDeps } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { loopToldToday, toldToday, toldTodayTool, TOLD_PAGE } from '../src/output/told-today';
import { nothingToSend } from './helpers/run-end';

const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);
const MIN = 60_000;
const inObject = <T>(name: string, work: (sql: SqlStorage, storage: DurableObjectStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql, state.storage); });

describe('told today in a run is paged, never dropped', () => {
  it('a run shows every message and action, the newest quiet note, and a line naming the read for the earlier ones', async () => {
    await inObject('told-paged-run', async (sql, storage) => {
      const clock = { now: T0 + 6 * 60 * MIN };
      const store = toldToday(sql);
      store.recordWaldo({ id: 'brief', at: T0 + 30 * MIN, surface: 'whatsapp', kind: 'said', text: 'Morning: two meetings, gym at six.' });
      for (const [n, reason] of ['nothing new in the mail', 'the 11:00 moved itself', 'only newsletters arrived'].entries())
        store.recordWaldo({ id: `quiet-${n}`, at: T0 + (60 + n * 60) * MIN, surface: null, kind: 'declined', text: 'Stayed quiet', reason, runId: `run-${n}` });
      store.recordWaldo({ id: 'moved', at: T0 + 4 * 60 * MIN, surface: null, kind: 'did', text: 'moved the gym block to 18:30' });
      store.recordWaldo({ id: 'quiet-last', at: T0 + 5 * 60 * MIN, surface: null, kind: 'declined', text: 'Stayed quiet', reason: 'the owner is in a meeting' });
      const prompts: string[] = [];
      const scheduler = new Scheduler(sql, storage, { ...productionDeps(), now: () => clock.now });
      let id = 0;
      const deps: OneLoopDeps = {
        jobs: loopJobs(sql, scheduler, () => clock.now), lease: runLease(sql, () => clock.now), inbox: memoryInbox(), told: loopToldToday(store), outbox: memoryOutbox(),
        life: { summary: () => 'Life model: nothing yet.', goals: () => '- ship' }, now: () => clock.now, zone: () => ZONE, localNow: () => '2026-11-30T13:00', notes: () => '',
        standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
        run: async (_t, text) => { prompts.push(text); return nothingToSend('nothing new'); }, record: () => undefined, newId: () => String(++id),
      };
      await seedLoop(deps);
      await scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(deps, entry.payload_refs.id!); } });
      const run = prompts.at(-1)!;
      const told = run.slice(run.indexOf('Told today'), run.indexOf('New since the last run'));
      expect(told).toContain('Morning: two meetings, gym at six.');
      expect(told).toContain('moved the gym block to 18:30');
      expect(told).toContain('chose not to: Stayed quiet because the owner is in a meeting');
      for (const reason of ['nothing new in the mail', 'the 11:00 moved itself', 'only newsletters arrived']) expect(told).not.toContain(reason);
      expect(told).toMatch(/3 earlier "chose not to" notes today.*told_today/);
    });
  });

  it('told_today reads every row of today with its reason, a page at a time', async () => {
    await inObject('told-paged-tool', async sql => {
      const now = T0 + 10 * 60 * MIN;
      const store = toldToday(sql);
      for (let n = 0; n < TOLD_PAGE + 2; n += 1)
        store.recordWaldo({ id: `q-${n}`, at: T0 + n * 10 * MIN, surface: null, kind: 'declined', text: 'Stayed quiet', reason: `reason ${n}` });
      const tool = toolTodayTool(store, now);
      const first = await tool.handle({}, {} as never);
      expect(first.ok).toBe(true);
      const page = (first as { data: { entries: string[]; next_cursor: number | null } }).data;
      expect(page.entries).toHaveLength(TOLD_PAGE);
      expect(page.entries[0]).toContain('chose not to: Stayed quiet because reason 0');
      const second = (await tool.handle({ cursor: page.next_cursor! }, {} as never) as { data: { entries: string[]; next_cursor: number | null } }).data;
      expect(second.entries.map(line => line.split('because ')[1])).toEqual([`reason ${TOLD_PAGE}`, `reason ${TOLD_PAGE + 1}`]);
      expect(second.next_cursor).toBeNull();
      expect(toolNameSchema.safeParse('told_today').success).toBe(true);
    });
  });
});

const toolTodayTool = (store: ReturnType<typeof toldToday>, now: number) => toldTodayTool(() => store, { now: () => new Date(now), timezone: ZONE } as never);
