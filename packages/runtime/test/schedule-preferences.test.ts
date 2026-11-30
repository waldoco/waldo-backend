import { manualAlarmStorage } from './helpers/manual-alarm-storage';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { SCHEDULE_KINDS } from '@waldo/contracts';
import { applySchedulePreferences, gateScheduleExecutors, LIVE_KINDS, reconcileSchedulePreferences, schedulePreferenceHandlers, schedulePreferences, schedulePreferencesLine } from '../src/channels/schedule-preferences';
import { armDayCards, dayPlanBook, ownerCardTime, setCardTime } from '../src/channels/day-cards';
import { loopBook } from '../src/channels/loops';
import { NIGHTLY_CATCH_UP_ID, NIGHTLY_ID } from '../src/channels/episodes';
import { DAY_CARDS } from '../src/prompt/day-cards';
import { MEMORY_DAYTIME_ID } from '../src/scheduler/retired-kinds';
import { Scheduler } from '../src/scheduler/multiplexer';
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
  const cardTime = (card: 'card:brief' | 'card:close', time: string) => ownerCardTime((id, at, every) => setCardTime({ scheduler, book: plans, kv: state.storage.kv, timezone: TZ, now: NOW, queued: () => false,
    enabled: prefs.enabled('daily_brief'), quiet: () => false }, id, at, every), card, time, false);
  const [tool] = schedulePreferenceHandlers(prefs, () => ctx, cardTime);
  const call = (args: unknown) => (tool!.handle as (input: unknown) => Promise<unknown>)(tool!.schema.parse(args));
  const ids = () => [NIGHTLY_ID, OLD_BRIEF_SWEEP_ID, ...DAY_CARDS.map((card) => card.id)].filter((id) => scheduler.read(id) !== null);
  return { scheduler, loops, prefs, plans, ctx, call, ids };
};

describe('schedule preferences', () => {
  it('defaults everything on and arms every out-of-the-box entry', async () => {
    await withOwner(async ({ prefs, ctx, ids }) => {
      expect(Object.values(prefs.all()).every(Boolean)).toBe(true);
      expect(Object.keys(prefs.all())).toEqual([...SCHEDULE_KINDS]);
      await applySchedulePreferences(prefs.all(), ctx);
      expect(ids().sort()).toEqual([NIGHTLY_ID, ...DAY_CARDS.map((card) => card.id)].sort());
    });
  });

  it('turning each kind off cancels only its entries and shows in the ledger line', async () => {
    await withOwner(async ({ prefs, ctx, call, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      const armed = ids();
      // heartbeat is retired: turning it off answers so and changes nothing.
      expect(await call({ action: 'off', kind: 'heartbeat' })).toMatchObject({ ok: true, data: { said: 'That one is retired; nothing changed.' } });
      expect(ids()).toEqual(armed);
      expect(ids()).toContain(NIGHTLY_ID);
      await call({ action: 'off', kind: 'daily_brief' });
      expect(ids().some((id) => id.startsWith('card:'))).toBe(false);
      await call({ action: 'off', kind: 'nightly' });
      expect(ids()).toEqual([]);
      const line = schedulePreferencesLine(prefs.all());
      // heartbeat is retired: an old value is kept, but the owner is not offered it.
      expect(line).not.toContain('heartbeat');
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
      for (const kind of SCHEDULE_KINDS) await call({ action: 'off', kind });
      expect(ids()).toEqual([]);
      await call({ action: 'on', kind: 'nightly' });
      expect(ids()).toEqual([NIGHTLY_ID]);
      await call({ action: 'reset' });
      expect(Object.values(prefs.all()).every(Boolean)).toBe(true);
      expect(ids().length).toBe(1 + DAY_CARDS.length);
      await applySchedulePreferences(prefs.all(), ctx);
      expect(ids().length).toBe(1 + DAY_CARDS.length);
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

  it('event briefs are retired like heartbeat: on or off answers so, arms and cancels nothing, and the owner is not offered them', async () => {
    await withOwner(async ({ scheduler, prefs, ctx, call, ids }) => {
      await applySchedulePreferences(prefs.all(), ctx);
      const armed = ids();
      for (const action of ['off', 'on'] as const) {
        expect(await call({ action, kind: 'event_briefs' })).toMatchObject({ ok: true, data: { said: 'That one is retired; nothing changed.' } });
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
    { kind: 'nightly', id: NIGHTLY_ID, sched: 'dreaming', recurrence: { type: 'interval', every_ms: 86_400_000, phase_ms: 0 } },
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

  it.each([['a nightly catch-up', NIGHTLY_CATCH_UP_ID], ['a daytime memory pass', MEMORY_DAYTIME_ID]])('%s follows the nightly preference: off clears a due one unrun, and turning nightly off cancels it', async (_label, id) => {
    await withOwner(async ({ scheduler, prefs, ctx }) => {
      const catchUp = () => scheduler.schedule({ id, kind: 'dreaming', payloadRefs: { id }, occurrenceAt: NOW, dueAt: NOW, recurrence: null });
      const ran: string[] = [];
      const executors = gateScheduleExecutors({ dreaming: async (entry: { id: string }) => { ran.push(entry.id); } } as ScheduleExecutors, prefs, scheduler);
      prefs.set('nightly', false);
      await catchUp();
      await scheduler.dispatchDue(executors);
      expect([ran, scheduler.read(id)]).toEqual([[], null]);
      await catchUp();
      await reconcileSchedulePreferences(prefs.all(), ctx);
      expect(scheduler.read(id)).toBeNull();
      prefs.set('nightly', true);
      await catchUp();
      prefs.set('nightly', false);
      await applySchedulePreferences(prefs.all(), ctx, 'nightly');
      expect(scheduler.read(id)).toBeNull();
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
    await withOwner(async ({ prefs, ctx }) => {
      prefs.set('nightly', false);
      expect(prefs.all().nightly).toBe(false);
      await reconcileSchedulePreferences(prefs.all(), ctx);
      expect(ctx.scheduler.read(NIGHTLY_ID)).toBeNull();
    });
  });
});

describe('the owner sets the Brief or the Close time in chat', () => {
  // 02:00 UTC is 07:30 in Kolkata: the Brief is still due at 08:00 and the Close at 21:30.
  const local = (clock: string) => Date.parse(`2026-10-07T${clock}:00+05:30`);
  it('keeps the time every day, moves today\'s card at once and hands the model the receipt to say', async () => {
    await withOwner(async ({ scheduler, plans, call }) => {
      await armDayCards(scheduler, plans, TZ, NOW);
      expect(await call({ action: 'time', card: 'close', time: '22:15' })).toMatchObject({ ok: true, data: { said: 'Saved. Your Close comes at 10:15pm.' } });
      expect([plans.pins(), scheduler.read('card:close')?.due_at]).toEqual([{ 'card:close': '22:15' }, local('22:15')]);
      // Past now while today's Brief is still due at 08:00: it goes now, once, and the time holds from tomorrow.
      expect(await call({ action: 'time', card: 'brief', time: '07:10' })).toMatchObject({ ok: true, data: { said: "Saved. Your Brief comes at 7:10am. Today's is on its way now." } });
      expect(scheduler.read('card:brief')?.due_at).toBe(NOW);
      expect(await call({ action: 'time', card: 'brief', time: '07:10' })).toMatchObject({ ok: true, data: { said: 'Your Brief already comes at 7:10am.' } });
    });
  });

  it('with the day cards off, keeps the time and says they are off', async () => {
    await withOwner(async ({ plans, call }) => {
      await call({ action: 'off', kind: 'daily_brief' });
      expect(await call({ action: 'time', card: 'brief', time: '06:45' })).toMatchObject({ ok: true, data: { said: 'Saved. Your Brief comes at 6:45am. Your day cards are off; it comes at this time once you turn them on.' } });
      expect(plans.pins()).toEqual({ 'card:brief': '06:45' });
    });
  });

  it('refuses honestly, changing nothing, where the card row cannot be read or no time writer is wired', async () => {
    await withOwner(async ({ scheduler, plans, call }) => {
      scheduler.lookup = () => ({ state: 'unreadable' });
      expect(await call({ action: 'time', card: 'brief', time: '07:10' })).toMatchObject({ ok: false, code: 'rejected', error: 'That cannot be changed right now. Try again later.' });
      expect(plans.pins()).toEqual({});
    });
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`sched-prefs-${sequence++}`)), async (_i, state) => {
      ensureSchema(state.storage);
      const prefs = schedulePreferences(state.storage.sql, loopBook(state.storage.sql, { newId: () => 'l1', now: () => NOW }));
      const [tool] = schedulePreferenceHandlers(prefs, () => ({ scheduler: new Scheduler(state.storage.sql, manualAlarmStorage(state.storage), deps()), plans: dayPlanBook(state.storage.sql), timezone: TZ, now: NOW }));
      expect(await (tool!.handle as (input: unknown) => Promise<unknown>)(tool!.schema.parse({ action: 'time', card: 'brief', time: '07:10' }))).toMatchObject({ ok: false, code: 'rejected' });
    });
  });
});
