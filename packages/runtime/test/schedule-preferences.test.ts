import { manualAlarmStorage } from './helpers/manual-alarm-storage';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { SCHEDULE_KINDS } from '@waldo/contracts';
import { applySchedulePreferences, gateScheduleExecutors, LIVE_KINDS, reconcileSchedulePreferences, schedulePreferenceHandlers, schedulePreferences, schedulePreferencesLine } from '../src/channels/schedule-preferences';
import { dayPlanBook, loopCardTime, ownerCardTime } from '../src/channels/day-cards';
import { appScheduleTimeReceiptV1 } from '../../contracts/src/app/controls';
import { loopBook } from '../src/channels/loops';
import { NIGHTLY_CATCH_UP_ID, NIGHTLY_ID } from '../src/channels/episodes';
import { DAY_CARDS } from '../src/prompt/day-cards';
import { MEMORY_DAYTIME_ID } from '../src/scheduler/retired-kinds';
import { Scheduler } from '../src/scheduler/multiplexer';
import { DEFAULT_BASELINE, loopJobs, seedBaseline } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import type { Deps } from '../src/seams/deps';
import type { ScheduleExecutors } from '../src/scheduler/multiplexer';

let sequence = 0;
const NOW = Date.parse('2026-10-07T02:00:00Z');
const TZ = 'Asia/Kolkata';
// The row id the retired event-brief sweep used; no preference arms it now.
const OLD_BRIEF_SWEEP_ID = 'event-brief-sweep';
const deps = (): Deps => ({ now: () => NOW, newRunId: () => 'run-fixed', newOutboxId: () => 'out-fixed', sha256Hex: async () => 'sha-fixed' });
const withOwner = <T>(work: (ctx: ReturnType<typeof build>) => Promise<T>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`sched-prefs-${sequence++}`)), async (_i, state) => {
    ensureSchema(state.storage);
    return work(build(state));
  });
const build = (state: DurableObjectState) => {
  const sql = state.storage.sql;
  const scheduler = new Scheduler(sql, manualAlarmStorage(state.storage), deps());
  const loops = loopBook(sql, { newId: () => 'l1', now: () => NOW });
  const prefs = schedulePreferences(sql, loops);
  const plans = dayPlanBook(sql);
  const ctx = { scheduler, plans, timezone: TZ, now: NOW };
  // The owner's time moves the loop's baseline rows, as the owner object wires it.
  const jobs = loopJobs(sql, scheduler, () => NOW);
  const cardTime = (card: 'card:brief' | 'card:close', time: string) => ownerCardTime((id, at, every) => loopCardTime({ jobs, book: plans, timezone: TZ, now: NOW, quiet: () => false }, id, at, every), card, time, false);
  const [tool] = schedulePreferenceHandlers(prefs, () => ctx, cardTime);
  const call = (args: unknown) => (tool!.handle as (input: unknown) => Promise<unknown>)(tool!.schema.parse(args));
  const ids = () => [NIGHTLY_ID, OLD_BRIEF_SWEEP_ID, ...DAY_CARDS.map((card) => card.id)].filter((id) => scheduler.read(id) !== null);
  return { scheduler, jobs, loops, prefs, plans, ctx, call, ids };
};

describe('schedule preferences', () => {
  it('defaults everything on and arms the nightly pass; the Brief, Check-in and Close are the loop\'s, not rows here', async () => {
    await withOwner(async ({ prefs, ctx, ids }) => {
      expect(Object.values(prefs.all()).every(Boolean)).toBe(true);
      expect(Object.keys(prefs.all())).toEqual([...SCHEDULE_KINDS]);
      await applySchedulePreferences(prefs.all(), ctx);
      expect(ids()).toEqual([NIGHTLY_ID]);
    });
  });

  it('turning each kind off cancels only its entries and shows in the ledger line', async () => {
    await withOwner(async ({ prefs, ctx, call, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      const armed = ids();
      // heartbeat is retired: the tool no longer takes it, and nothing changes.
      expect(() => call({ action: 'off', kind: 'heartbeat' })).toThrow();
      expect(ids()).toEqual(armed);
      expect(ids()).toContain(NIGHTLY_ID);
      await call({ action: 'off', kind: 'daily_brief' });
      expect(ids().some((id) => id.startsWith('card:'))).toBe(false);
      // The overnight memory pass is Waldo's own thinking: the tool takes no switch for it and it stays armed.
      expect(() => call({ action: 'off', kind: 'nightly' })).toThrow();
      expect(ids()).toEqual([NIGHTLY_ID]);
      const line = schedulePreferencesLine(prefs.all());
      // heartbeat and nightly are retired: an old value is kept, but the owner is not offered them.
      expect(line).not.toContain('heartbeat');
      expect(line).not.toContain('nightly');
      expect(line).toContain('followups (mail and calendar follow-ups) on');
    });
  });

  it('followups share the proactivity setting, so both views agree', async () => {
    await withOwner(async ({ prefs, loops, call }) => {
      await call({ action: 'off', kind: 'followups' });
      expect(loops.proactivity().followups).toBe(false);
      expect(prefs.all().followups).toBe(false);
      loops.setProactivity({ ...loops.proactivity(), followups: true });
      expect(prefs.all().followups).toBe(true);
    });
  });

  it('on re-arms, and reset restores every default including followups', async () => {
    await withOwner(async ({ prefs, ctx, call, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      for (const kind of LIVE_KINDS) await call({ action: 'off', kind });
      expect(ids()).toEqual([NIGHTLY_ID]);
      await call({ action: 'reset' });
      expect(Object.values(prefs.all()).every(Boolean)).toBe(true);
      expect(ids()).toEqual([NIGHTLY_ID]);
      await applySchedulePreferences(prefs.all(), ctx);
      expect(ids()).toEqual([NIGHTLY_ID]);
    });
  });

  it('keeps the health proposal mode as the owner set it, shows it in the ledger line, and reset returns it to auto', async () => {
    await withOwner(async ({ prefs, call }) => {
      expect(prefs.healthMode()).toBe('auto');
      expect(schedulePreferencesLine(prefs.all(), prefs.healthMode())).toContain('health_proposals (one proposed plan change when a health zone change meets a coming decision) on, auto');
      await call({ action: 'on', kind: 'health_proposals', mode: 'shadow' });
      expect([prefs.healthMode(), prefs.enabled('health_proposals')]).toEqual(['shadow', true]);
      expect(schedulePreferencesLine(prefs.all(), prefs.healthMode())).toContain('on, shadow');
      await call({ action: 'off', kind: 'health_proposals' });
      expect([prefs.healthMode(), prefs.enabled('health_proposals')]).toEqual(['shadow', false]);
      expect(schedulePreferencesLine(prefs.all(), prefs.healthMode())).toContain('health_proposals (one proposed plan change when a health zone change meets a coming decision) off');
      await call({ action: 'reset' });
      expect([prefs.healthMode(), prefs.enabled('health_proposals')]).toEqual(['auto', true]);
    });
  });

  it('event briefs are retired like heartbeat: the tool refuses them, nothing is armed or cancelled, and the owner is not offered them', async () => {
    await withOwner(async ({ scheduler, prefs, ctx, call, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      const armed = ids();
      for (const action of ['off', 'on'] as const) {
        expect(() => call({ action, kind: 'event_briefs' })).toThrow();
        expect(ids()).toEqual(armed);
      }
      expect(scheduler.read(OLD_BRIEF_SWEEP_ID)).toBeNull();
      expect(LIVE_KINDS).not.toContain('event_briefs');
      expect(schedulePreferencesLine(prefs.all())).not.toContain('event_briefs');
      // An old off value no longer gates a sweep row an older release left: the row reaches its own executor, the retired drain.
      prefs.set('event_briefs', false);
      await scheduler.schedule({ id: OLD_BRIEF_SWEEP_ID, kind: 'pre_activity_spot', payloadRefs: { id: OLD_BRIEF_SWEEP_ID }, occurrenceAt: NOW, dueAt: NOW, recurrence: { type: 'interval', every_ms: 600_000, phase_ms: 0 } });
      const ran: string[] = [];
      await scheduler.dispatchDue(gateScheduleExecutors({ pre_activity_spot: async (entry: { id: string }) => { ran.push(entry.id); } } as ScheduleExecutors, prefs, scheduler, () => 'drop'));
      expect(ran).toEqual([OLD_BRIEF_SWEEP_ID]);
    });
  });

  it('on and off need a kind', async () => {
    await withOwner(async ({ call }) => {
      expect(await call({ action: 'off' })).toMatchObject({ ok: false, code: 'invalid_args' });
    });
  });
});

describe('schedule preferences survive an interrupt between the save and the cancel', () => {
  const KIND_CASES = [
    { kind: 'daily_brief', id: DAY_CARDS[1]!.id, sched: 'brief', recurrence: null },
  ] as const;
  for (const c of KIND_CASES) {
    it(`does not run a due ${c.kind} entry that the owner already turned off, and clears it`, async () => {
      await withOwner(async ({ scheduler, prefs }) => {
        // The preference was saved, the process stopped before the cancel: the entry is still armed and due.
        prefs.set(c.kind, false);
        await scheduler.schedule({ id: c.id, kind: c.sched, payloadRefs: { id: c.id }, occurrenceAt: NOW, dueAt: NOW, recurrence: c.recurrence } as never);
        const ran: string[] = [];
        const spy = async (entry: { id: string }) => { ran.push(entry.id); };
        const executors = gateScheduleExecutors({ [c.sched]: spy } as ScheduleExecutors, prefs, scheduler);
        await scheduler.dispatchDue(executors);
        expect(ran).toEqual([]);
        expect(scheduler.read(c.id)).toBeNull();
      });
    });
    it(`still runs a due ${c.kind} entry while it is on`, async () => {
      await withOwner(async ({ scheduler, prefs }) => {
        await scheduler.schedule({ id: c.id, kind: c.sched, payloadRefs: { id: c.id }, occurrenceAt: NOW, dueAt: NOW, recurrence: c.recurrence } as never);
        const ran: string[] = [];
        await scheduler.dispatchDue(gateScheduleExecutors({ [c.sched]: async (entry: { id: string }) => { ran.push(entry.id); } } as ScheduleExecutors, prefs, scheduler));
        expect(ran).toEqual([c.id]);
      });
    });
  }

  it.each([['the nightly pass', NIGHTLY_ID], ['a nightly catch-up', NIGHTLY_CATCH_UP_ID], ['a daytime memory pass', MEMORY_DAYTIME_ID]])('%s runs and stays armed under an old stored nightly off: no preference holds the memory pass', async (_label, id) => {
    await withOwner(async ({ scheduler, prefs, ctx }) => {
      const arm = () => scheduler.schedule({ id, kind: 'dreaming', payloadRefs: { id }, occurrenceAt: NOW, dueAt: NOW, recurrence: null });
      const ran: string[] = [];
      prefs.set('nightly', false);
      await arm();
      await reconcileSchedulePreferences(prefs.all(), ctx);
      await applySchedulePreferences(prefs.all(), ctx, 'nightly');
      expect(scheduler.read(id)).not.toBeNull();
      await scheduler.dispatchDue(gateScheduleExecutors({ dreaming: async (entry: { id: string }) => { ran.push(entry.id); } } as ScheduleExecutors, prefs, scheduler));
      expect(ran).toEqual([id]);
    });
  });

  it('arms the nightly pass on a full apply even when an older release stored it off', async () => {
    await withOwner(async ({ prefs, ctx, ids }) => {
      prefs.set('nightly', false);
      await applySchedulePreferences(prefs.all(), ctx);
      expect(ids()).toEqual([NIGHTLY_ID]);
    });
  });

  it('startup reconcile cancels every entry of a kind that is off and arms nothing it should not', async () => {
    await withOwner(async ({ prefs, ctx, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      prefs.set('daily_brief', false);
      await reconcileSchedulePreferences(prefs.all(), ctx);
      expect(ids().some((id) => id.startsWith('card:'))).toBe(false);
      expect(ids()).toContain(NIGHTLY_ID);
    });
  });

  it('a save that fails to apply is retried by the same tool call, preferences stay as saved', async () => {
    await withOwner(async ({ prefs, ctx, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      prefs.set('daily_brief', false);
      expect(prefs.all().daily_brief).toBe(false);
      await reconcileSchedulePreferences(prefs.all(), ctx);
      expect(ids()).toEqual([NIGHTLY_ID]);
    });
  });
});

describe('the owner sets the Brief or the Close time in chat', () => {
  // 02:00 UTC is 07:30 in Kolkata, on 7 October.
  const DAY = '2026-10-07';
  const local = (clock: string) => Date.parse(`${DAY}T${clock}:00+05:30`);
  const said = (card: 'card:brief' | 'card:close', time: string, today: Parameters<typeof appScheduleTimeReceiptV1>[0]['today']) => appScheduleTimeReceiptV1({ card, time, today, noLaterThan: false }).message;
  it('keeps the time every day, moves today\'s baseline row at once and hands the model the receipt to say', async () => {
    await withOwner(async ({ jobs, plans, call }) => {
      // Today's Brief is still to come at 08:00, so an earlier time already past sends it now.
      await seedBaseline(jobs, NOW, TZ, { ...DEFAULT_BASELINE, brief: 8 * 60 });
      expect(await call({ action: 'time', card: 'close', time: '22:15' })).toMatchObject({ ok: true, data: { said: said('card:close', '22:15', 'planned') } });
      expect([plans.pins(), jobs.get(`baseline:close:${DAY}`)?.due_at]).toEqual([{ 'card:close': '22:15' }, local('22:15')]);
      expect(await call({ action: 'time', card: 'brief', time: '07:10' })).toMatchObject({ ok: true, data: { said: said('card:brief', '07:10', 'now') } });
      expect(jobs.get(`baseline:brief:${DAY}`)?.due_at).toBe(NOW);
      expect(await call({ action: 'time', card: 'brief', time: '07:10' })).toMatchObject({ ok: true, data: { said: said('card:brief', '07:10', 'unchanged') } });
    });
  });

  it('refuses honestly, changing nothing, where no time writer is wired', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`sched-prefs-${sequence++}`)), async (_i, state) => {
      ensureSchema(state.storage);
      const plans = dayPlanBook(state.storage.sql);
      const prefs = schedulePreferences(state.storage.sql, loopBook(state.storage.sql, { newId: () => 'l1', now: () => NOW }));
      const [tool] = schedulePreferenceHandlers(prefs, () => ({ scheduler: new Scheduler(state.storage.sql, manualAlarmStorage(state.storage), deps()), plans, timezone: TZ, now: NOW }));
      expect(await (tool!.handle as (input: unknown) => Promise<unknown>)(tool!.schema.parse({ action: 'time', card: 'brief', time: '07:10' }))).toMatchObject({ ok: false, code: 'rejected' });
      expect(plans.pins()).toEqual({});
    });
  });
});
