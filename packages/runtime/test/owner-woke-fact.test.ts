import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { getHealthArgsSchema } from '../../contracts/src/tools/schemas/reads';
import { loopInboxPort } from '../src/inbox/loop-port';
import { ownerWokeFact } from '../src/inbox/owner-woke';
import { inboxStore } from '../src/inbox/store';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';

// The night ending is a fact the loop reads, as OwnerDO.loopInbox() lands it: the append wakes the loop through its merge
// window, and the model decides whether to bring the Brief forward. No reading, time or duration rides in the fact.
const ZONE = 'Asia/Kolkata';
const NOW = Date.parse('2026-11-30T01:40:00Z');
describe('owner woke', () => {
  it('lands once per local day as a device fact, arms a facts loop run, and its summary carries no health reading', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('owner-woke-fact')), async (_i, state) => {
      ensureSchema(state.storage);
      const sql = state.storage.sql;
      let now = NOW;
      const jobs = loopJobs(sql, new Scheduler(sql, state.storage, { ...productionDeps(), now: () => now }), () => now);
      const armed: string[] = [];
      const inbox = inboxStore(sql, () => now, () => { void jobs.factsArrived().then(row => armed.push(row.id)); });
      expect(inbox.append(ownerWokeFact(now, ZONE))).toMatchObject({ state: 'inserted' });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(armed).toHaveLength(1);
      expect(jobs.get(armed[0]!)).toMatchObject({ kind: 'facts', due_at: NOW + 120_000 });
      expect(armed[0]).toMatch(/^facts:/);
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact).toMatchObject({ kind: 'device', summary: 'The owner woke: the night ended, from their sleep readings' });
      // The night and what it gave back are two reads away: the nightly sleep read gives each night's start, end, stages and
      // efficiency, and the day read today's Recovery. Both calls are ones get_health accepts.
      expect(fact!.read_with).toBe('get_health with signals ["sleep","sleep_deep","sleep_rem","sleep_awake","sleep_efficiency"] and aggregation "nightly" (each night\'s from and to), and get_health with what "day" and today\'s day for Recovery');
      const signals = JSON.parse(/signals (\[[^\]]+\])/.exec(fact!.read_with!)![1]!) as string[];
      expect(getHealthArgsSchema.safeParse({ signals, from: '2026-11-29', to: '2026-11-30', aggregation: 'nightly' }).success).toBe(true);
      expect(getHealthArgsSchema.safeParse({ what: 'day', day: '2026-11-30' }).success).toBe(true);
      expect(fact!.summary).not.toMatch(/\d/);
      // A second signal the same local morning (a wearable after the phone) is the same fact: no second wake.
      now += 30 * 60_000;
      expect(inbox.append(ownerWokeFact(now, ZONE))).toMatchObject({ state: 'duplicate' });
      // The next local morning is a new one.
      now = Date.parse('2026-12-01T01:40:00Z');
      expect(inbox.append(ownerWokeFact(now, ZONE))).toMatchObject({ state: 'inserted' });
    });
  });
});
