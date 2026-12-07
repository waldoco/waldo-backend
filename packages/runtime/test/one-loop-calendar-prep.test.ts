import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import { claimStore } from '../src/memory/claims';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, seedLoop, type OneLoopDeps } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { ensureSchema } from '../src/tracer/schema';
import { sends, nothingToSend } from './helpers/run-end';

// Meeting prep has no path of its own: a calendar fact reaches a run, the model sets a timer before the
// meeting, and that timer's run prepares. The model's replies are scripted; what is checked is that each step reaches it.
const ZONE = 'Asia/Kolkata';
const meeting = (change: 'created' | 'updated', at: number): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.calendar('owner@example.com', 'primary', 'ev-review', `${change}-${at}`), occurred_at: at,
  body: { kind: 'calendar', account: 'owner@example.com', calendar_id: 'primary', event_id: 'ev-review', change, title: 'Product review with Priya', starts_at: '2026-11-30T14:00:00+05:30', ends_at: '2026-11-30T15:00:00+05:30' },
});

describe('meeting prep through the one loop', () => {
  it('a run sees the meeting with Priya, sets a timer before it, and the timer run is what prepares', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('calendar-prep-1')), async (_i, state) => {
      ensureSchema(state.storage);
      const sql = state.storage.sql;
      let now = zonedMinute('2026-11-30', 7 * 60, ZONE);
      const scheduler = new Scheduler(sql, state.storage, { ...productionDeps(), now: () => now });
      const inbox = inboxStore(sql, () => now);
      inbox.append(meeting('created', now));
      const prompts: string[] = [];
      const replies = [
        nothingToSend('the review is at 14:00', { timers: [{ op: 'add', at: '2026-11-30T13:30', note: 'Prepare the owner for the 14:00 product review with Priya: what she asked for last time and the open decision.' }] }),
        sends('Your review with Priya is at 14:00. She asked for the pricing numbers last time; the open decision is the launch date.'),
      ];
      const outbox = memoryOutbox();
      let id = 0;
      const deps: OneLoopDeps = {
        jobs: loopJobs(sql, scheduler, () => now), lease: runLease(sql, () => now), inbox: loopInboxPort(inbox), told: memoryToldToday(), outbox,
        life: { summary: () => 'People: Priya, product lead, works with the owner on pricing.', goals: () => '' },
        now: () => now, zone: () => ZONE, localNow: () => '2026-11-30T07:31', notes: () => '', standingFacts: async () => [], inventory: () => [],
        consent: () => true, quietUntil: () => null, run: async (_trace, text, scope) => { prompts.push(`${scope.standing ?? ''}\n\n${text}`); return replies.shift() ?? nothingToSend('done'); },
        record: () => undefined, newId: () => String(++id),
      };
      const pass = async () => { await seedLoop(deps); await scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(deps, entry.payload_refs.id!); } }); };
      now = zonedMinute('2026-11-30', 451, ZONE);
      await pass();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('Calendar created: Product review with Priya at 2026-11-30T14:00:00+05:30');
      expect(prompts[0]).toContain('People: Priya');
      expect(outbox.sent).toHaveLength(0);
      const timer = deps.jobs.upcoming().find(job => job.note.startsWith('Prepare the owner'));
      expect(timer?.due_at).toBe(zonedMinute('2026-11-30', 13 * 60 + 30, ZONE));
      now = zonedMinute('2026-11-30', 13 * 60 + 31, ZONE);
      await pass();
      expect(prompts.at(-1)).toContain('Prepare the owner for the 14:00 product review with Priya');
      expect(outbox.sent.map(sent => sent.words)).toEqual(['Your review with Priya is at 14:00. She asked for the pricing numbers last time; the open decision is the launch date.']);
    });
  });

  it('a calendar change fact wakes the loop through the merge window', async () => {
    const { OwnerDO } = await import('../src/channels/owner-do');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('calendar-prep-2')), async (_i, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      expect(await owner.appendFacts([meeting('updated', Date.now())])).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(state.storage.sql.exec("SELECT id FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed'").toArray()).toHaveLength(1);
    });
  });
});
