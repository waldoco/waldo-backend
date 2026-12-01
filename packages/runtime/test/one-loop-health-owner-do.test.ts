import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { HEALTH_TRIGGER_ID } from '../src/health/trigger';
import { setHealthModelUse } from '../src/ingress/health-consent';
import { inboxDedupeKey, inboxFactBodySchema } from '@waldo/contracts';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// Under the one loop a health change is a fact for the loop's next run, never a run of the health trigger: a zone change
// arms no trigger row and lands as a health_changed fact while the owner lets Waldo use their health, and a trigger row an
// older release left is drained when due.
const { OwnerDO } = await import('../src/channels/owner-do');
const OWNER_ID = '6a1f3c2e-9b84-4d17-a5e0-3c7b9d2f1e48';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T09:00:00Z`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const inOwner = <T>(name: string, oneLoop: boolean, work: (owner: InstanceType<typeof OwnerDO>, state: DurableObjectState, scheduler: Scheduler) => Promise<T>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, ...(oneLoop ? { ONE_LOOP: '1' } : {}) });
    try { return await work(owner, state, new Scheduler(state.storage.sql, state.storage, productionDeps())); } finally { await state.storage.deleteAlarm(); }
  });
const runtime = (owner: InstanceType<typeof OwnerDO>) => (owner as unknown as { setup(channel: string): { ready: Promise<void>; healthChanged(day: string): Promise<void> } }).setup('app');

describe('a health change under the one loop', () => {
  it('arms no health-trigger run; without the switch the old path still arms it', async () => {
    await inOwner('health-loop-on', true, async (owner, _state, scheduler) => {
      await runtime(owner).ready;
      await runtime(owner).healthChanged(DAY);
      expect(scheduler.lookup(HEALTH_TRIGGER_ID).state).toBe('absent');
    });
    await inOwner('health-loop-off', false, async (owner, _state, scheduler) => {
      await runtime(owner).ready;
      await runtime(owner).healthChanged(DAY);
      expect(scheduler.lookup(HEALTH_TRIGGER_ID).state).not.toBe('absent');
    });
  });

  it('lands as one health_changed fact while health model use is on, and as nothing while it is off or never asked', async () => {
    const facts = (state: DurableObjectState) => state.storage.sql.exec<{ dedupe_key: string; body: string }>("SELECT dedupe_key, body FROM inbox_facts WHERE dedupe_key LIKE 'health_changed:%'").toArray();
    await inOwner('health-fact-on', true, async (owner, state) => {
      setHealthModelUse(state.storage.kv, true);
      await runtime(owner).ready;
      await runtime(owner).healthChanged(DAY);
      await runtime(owner).healthChanged(DAY);
      expect(facts(state)).toEqual([{ dedupe_key: inboxDedupeKey.healthChanged(DAY, ['zone_change']), body: JSON.stringify({ kind: 'health_changed', day: DAY, reasons: ['zone_change'] }) }]);
    });
    for (const [name, consent] of [['health-fact-off', false], ['health-fact-unasked', null]] as const) {
      await inOwner(name, true, async (owner, state) => {
        if (consent !== null) setHealthModelUse(state.storage.kv, consent);
        await runtime(owner).ready;
        await runtime(owner).healthChanged(DAY);
        expect(facts(state)).toEqual([]);
      });
    }
  });

  it('drains a health-trigger row an older release left, when it comes due', async () => {
    await inOwner('health-loop-drain', true, async (owner, state, scheduler) => {
      await scheduler.schedule({ id: HEALTH_TRIGGER_ID, kind: 'patrol', occurrenceAt: NOW - 60_000, dueAt: NOW - 60_000, payloadRefs: { id: HEALTH_TRIGGER_ID } });
      await state.storage.deleteAlarm();
      await owner.alarm();
      expect(scheduler.lookup(HEALTH_TRIGGER_ID).state).toBe('absent');
      const hops = state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'schedule_entry'").toArray().map(row => row.note);
      expect(hops).toContain('retired_kind');
      expect(hops).not.toContain('held_one_loop');
    });
  });
});

describe('the health_changed fact', () => {
  it('carries a local day and reason names only, each reason once', () => {
    expect(inboxFactBodySchema.safeParse({ kind: 'health_changed', day: '2026-12-01', reasons: ['zone_change', 'load_jump'] }).success).toBe(true);
    expect(inboxFactBodySchema.safeParse({ kind: 'health_changed', day: '2026-12-01', reasons: ['zone_change', 'zone_change'] }).success).toBe(false);
    expect(inboxFactBodySchema.safeParse({ kind: 'health_changed', day: '2026-12-01', reasons: ['resting_hr_52'] }).success).toBe(false);
    expect(inboxFactBodySchema.safeParse({ kind: 'health_changed', day: '2026-12-01', reasons: [] }).success).toBe(false);
    expect(inboxFactBodySchema.safeParse({ kind: 'health_changed', day: '2026-12-01', reasons: ['zone_change'], value: 52 }).success).toBe(false);
  });
  it('dedupes on the day and the set of reasons, in any order', () => {
    expect(inboxDedupeKey.healthChanged('2026-12-01', ['load_jump', 'zone_change'])).toBe(inboxDedupeKey.healthChanged('2026-12-01', ['zone_change', 'load_jump']));
  });
});
