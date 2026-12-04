import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appScheduleTimeReceiptV1 } from '../../contracts/src/app/controls';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { dayPlanBook, loopCardTime, pinnedBaseline } from '../src/channels/day-cards';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { DEFAULT_BASELINE, loopJobs, ownerBaselineTime, seedBaseline, zonedMinute } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { claimStore } from '../src/memory/claims';
import { presenceAuthority } from './helpers/directory-presence';

const { OwnerDO } = await import('../src/channels/owner-do');

// The owner's Brief, Check-in and Close times are the loop's own baseline rows: a pinned time seeds later days,
// and setting one moves today's and tomorrow's rows unless they already ran.
const ZONE = 'Asia/Kolkata', DAY = '2026-11-30', NEXT = '2026-12-01';
const at = (hhmm: string, day = DAY) => zonedMinute(day, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)), ZONE);
const world = <T>(name: string, now: number, work: (w: { jobs: ReturnType<typeof loopJobs>; plans: ReturnType<typeof dayPlanBook>; due: (id: string) => number | null }) => Promise<T>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_i, state) => {
    ensureSchema(state.storage);
    const sql = state.storage.sql, scheduler = new Scheduler(sql, state.storage, { ...productionDeps(), now: () => now });
    const jobs = loopJobs(sql, scheduler, () => now);
    const due = (id: string) => sql.exec<{ due_at: number }>('SELECT due_at FROM schedule WHERE id = ?', id).toArray()[0]?.due_at ?? null;
    try { return await work({ jobs, plans: dayPlanBook(sql), due }); } finally { await state.storage.deleteAlarm(); }
  });

describe('the pinned baseline', () => {
  it('takes the owner\'s pinned Brief, Check-in and Close, and the loop\'s defaults for the rest', () => {
    expect(pinnedBaseline({})).toEqual(DEFAULT_BASELINE);
    expect(pinnedBaseline({ 'card:brief': '06:15', 'card:close': '22:40' })).toEqual({ brief: 6 * 60 + 15, check_in: DEFAULT_BASELINE.check_in, close: 22 * 60 + 40 });
    expect(pinnedBaseline({ 'card:midday': 'noon' })).toEqual(DEFAULT_BASELINE);
  });
});

describe('the seeded Brief', () => {
  it('opens today\'s first Brief with the night and Recovery, and leaves the night out of one after the wake Brief', async () => {
    await world('brief-note-night', at('05:00'), async ({ jobs }) => {
      await seedBaseline(jobs, at('05:00'), ZONE);
      for (const day of [DAY, NEXT]) {
        const note = jobs.get(`baseline:brief:${day}`)?.note;
        expect(note).toContain('If it is today\'s first, open with last night and today\'s Recovery');
        expect(note).toContain('If today\'s Brief already went when they woke, leave the night out');
      }
      expect(jobs.get(`baseline:check_in:${DAY}`)?.note).not.toMatch(/night|Recovery/);
      expect(jobs.get(`baseline:close:${DAY}`)?.note).not.toMatch(/night|Recovery/);
    });
  });
});

describe('the owner sets a time', () => {
  it('every day: today\'s row and tomorrow\'s move, the pin is kept, and the receipt says planned', async () => {
    await world('owner-time-every', at('05:00'), async ({ jobs, plans, due }) => {
      await seedBaseline(jobs, at('05:00'), ZONE);
      expect(await loopCardTime({ jobs, book: plans, timezone: ZONE, now: at('05:00'), quiet: () => false }, 'card:brief', '06:15', true)).toBe('planned');
      expect(due(`baseline:brief:${DAY}`)).toBe(at('06:15'));
      expect(due(`baseline:brief:${NEXT}`)).toBe(at('06:15', NEXT));
      expect(jobs.get(`baseline:brief:${DAY}`)).toMatchObject({ status: 'armed', set_by: 'owner' });
      expect(plans.pins()).toEqual({ 'card:brief': '06:15' });
      expect(await loopCardTime({ jobs, book: plans, timezone: ZONE, now: at('05:00'), quiet: () => false }, 'card:brief', '06:15', true)).toBe('unchanged');
    });
  });

  it('today only: tomorrow keeps its time and nothing is pinned', async () => {
    await world('owner-time-today', at('05:00'), async ({ jobs, plans, due }) => {
      await seedBaseline(jobs, at('05:00'), ZONE);
      expect(await loopCardTime({ jobs, book: plans, timezone: ZONE, now: at('05:00'), quiet: () => false }, 'card:close', '20:00', false)).toBe('planned');
      expect(due(`baseline:close:${DAY}`)).toBe(at('20:00'));
      expect(due(`baseline:close:${NEXT}`)).toBe(zonedMinute(NEXT, DEFAULT_BASELINE.close, ZONE));
      expect(plans.pins()).toEqual({});
    });
  });

  it('a time already past runs today\'s row now while it was still to come; once it ran, the change starts tomorrow', async () => {
    await world('owner-time-past', at('07:00'), async ({ jobs, due }) => {
      await seedBaseline(jobs, at('07:00'), ZONE);
      expect(await ownerBaselineTime(jobs, 'brief', 6 * 60, at('07:00'), ZONE, true)).toBe('now');
      expect(due(`baseline:brief:${DAY}`)).toBe(at('07:00'));
      jobs.complete(`baseline:brief:${DAY}`);
      expect(await ownerBaselineTime(jobs, 'brief', 8 * 60, at('07:00'), ZONE, true)).toBe('sent');
      expect(due(`baseline:brief:${NEXT}`)).toBe(at('08:00', NEXT));
    });
  });

  it('a row already due is busy and stays; a slot with no row today and a past time is passed', async () => {
    await world('owner-time-busy', at('07:31'), async ({ jobs }) => {
      await seedBaseline(jobs, at('07:31'), ZONE);
      expect(await ownerBaselineTime(jobs, 'brief', 9 * 60, at('07:31'), ZONE, false)).toBe('busy');
    });
    await world('owner-time-passed', at('23:30'), async ({ jobs }) => {
      expect(await ownerBaselineTime(jobs, 'brief', 7 * 60, at('23:30'), ZONE, false)).toBe('passed');
    });
  });

  it('the owner\'s time re-arms a slot the model skipped; quiet hours and an unconfirmed zone are said', async () => {
    await world('owner-time-skipped', at('05:00'), async ({ jobs, plans, due }) => {
      await seedBaseline(jobs, at('05:00'), ZONE);
      await jobs.skip(`baseline:check_in:${DAY}`, 'nothing to raise', 'model');
      expect(await ownerBaselineTime(jobs, 'check_in', 14 * 60, at('05:00'), ZONE, false)).toBe('planned');
      expect(due(`baseline:check_in:${DAY}`)).toBe(at('14:00'));
      expect(await loopCardTime({ jobs, book: plans, timezone: ZONE, now: at('05:00'), quiet: when => when === at('06:30') }, 'card:brief', '06:30', true)).toBe('quiet');
      expect(await loopCardTime({ jobs, book: plans, timezone: ZONE, now: at('05:00'), armable: false, quiet: () => false }, 'card:close', '22:00', true)).toBe('zone');
      expect(plans.pins()['card:close']).toBe('22:00');
    });
  });

  it('with the daily Brief off, a Brief time is kept and its receipt says off; the Close moves as usual', async () => {
    await world('owner-time-brief-off', at('05:00'), async ({ jobs, plans, due }) => {
      await seedBaseline(jobs, at('05:00'), ZONE);
      const off = { jobs, book: plans, timezone: ZONE, now: at('05:00'), briefOff: true, quiet: () => false };
      expect(await loopCardTime(off, 'card:brief', '06:15', true)).toBe('off');
      expect(plans.pins()['card:brief']).toBe('06:15');
      expect(due(`baseline:brief:${DAY}`)).toBe(zonedMinute(DAY, DEFAULT_BASELINE.brief, ZONE));
      expect(await loopCardTime(off, 'card:close', '20:00', true)).toBe('planned');
    });
  });
});

describe('through the owner object', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it('the app\'s Brief time moves the loop\'s rows and its receipt says when, with no promise of an earlier wake', async () => {
    const OWNER_ID = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b', NAME = 'owner-time-app', NOW = at('05:00');
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
      if (fn === 'owner_runtime_authority') { const asked = JSON.parse(String(init?.body)) as { p_do_name: string }; return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' }); }
      if (fn === 'assert_channel_presence') return Response.json(true);
      if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
      return Response.json(null);
    });
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(NAME)), async (_i, state) => {
      try {
        claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
        state.storage.kv.put('do_name', NAME); state.storage.kv.put('app_subject', String(appSubjectFor(NAME)));
        state.storage.kv.put('timezone', ZONE); state.storage.kv.put('timezone_confirmed', true);
        const owner = new OwnerDO(state, { ...env, SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret',
          OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: ZONE, WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, WAKE_BRIEF: '1' } as never);
        const runtime = (owner as unknown as { setup(channel: string): { act(input: Readonly<{ action: string; id?: string; value?: string }>): Promise<unknown> } }).setup('app');
        const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
        await seedBaseline(jobs, NOW, ZONE);
        expect(await runtime.act({ action: 'schedule.set', id: 'card:brief', value: '06:15' })).toEqual(appScheduleTimeReceiptV1({ card: 'card:brief', time: '06:15', today: 'planned', noLaterThan: false }));
        const due = state.storage.sql.exec<{ due_at: number }>('SELECT due_at FROM schedule WHERE id = ?', `baseline:brief:${DAY}`).one().due_at;
        expect(due).toBe(at('06:15'));
        expect(dayPlanBook(state.storage.sql).pins()).toEqual({ 'card:brief': '06:15' });
        expect(await runtime.act({ action: 'schedule.set', id: 'daily_brief', value: 'off' })).toMatchObject({ state: 'recorded' });
        expect(await runtime.act({ action: 'schedule.set', id: 'card:brief', value: '06:45' })).toEqual(appScheduleTimeReceiptV1({ card: 'card:brief', time: '06:45', today: 'off', noLaterThan: false }));
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
