import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_DEVICE_TIMEZONE_PATH } from '../../contracts/src/app/core';
import { APP_DEVICE_POWER_PATH, APP_DEVICE_SLEEP_PLAN_PATH } from '../../contracts/src/app/device-signals';
import { appSubjectFor } from '../src/channels/app-api';
import { phoneLocale } from '../src/channels/device-signals';
import { traceBook } from '../src/channels/harness';
import { OwnerDO } from '../src/channels/owner-do';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';

// The device routes through the real owner object: a power report reaches the loop inbox, the phone's locale rides the zone
// call, and the sleep plan goes when either health consent is withdrawn. Synthetic device and times only.
const OWNER_ID = '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e';
const SESSION = 'c'.repeat(64);
const DEVICE = '0f1e2d3c-4b5a-4968-8776-655443322110';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    return Response.json(null);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

type Owner = Readonly<{ setup(channel: string): { ready: Promise<unknown> }; fetch(request: Request): Promise<Response>; setHealthModelUse(on: boolean): Promise<void>; healthStorageWithdrawn(): Promise<void> }>;
const withOwner = (prefix: string, run: (owner: Owner, state: DurableObjectState, post: (path: string, body: unknown) => Promise<{ status: number; body: unknown }>) => Promise<void>) => {
  const name = `${prefix}-${crypto.randomUUID()}`;
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    try {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, ONE_LOOP: '1', DEVICE_SIGNALS: '1' } as never) as unknown as Owner;
      await owner.setup('app').ready;
      const post = async (path: string, body: unknown) => {
        const response = await owner.fetch(new Request(`https://telegram-owner${path}`, { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': SESSION, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
        return { status: response.status, body: await response.json().catch(() => null) as unknown };
      };
      await run(owner, state, post);
    } finally { await state.storage.deleteAlarm(); }
  });
};
const deviceFacts = (state: DurableObjectState) => state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts").toArray().map(row => JSON.parse(row.body) as { kind: string; event?: string }).filter(body => body.kind === 'device');
const plans = (state: DurableObjectState) => state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM device_sleep_plans').one().n;
const sleepPlan = (request_id: string) => ({ request_id, device_id: DEVICE, observed_at: new Date().toISOString(), next_alarm_at: '2031-03-13T06:30:00+05:30', bedtime: { start: '23:00', end: '06:30' } });

describe('device signals in the owner object', () => {
  it('a power report is taken once and reaches the loop inbox; a replay answers the first receipt', async () => {
    await withOwner('device-power', async (_owner, state, post) => {
      const body = { request_id: 'power-req-0001', device_id: DEVICE, observed_at: new Date().toISOString(), state: 'charging' };
      expect(await post(APP_DEVICE_POWER_PATH, body)).toEqual({ status: 200, body: { request_id: 'power-req-0001', replayed: false, status: 'accepted' } });
      expect(await post(APP_DEVICE_POWER_PATH, body)).toEqual({ status: 200, body: { request_id: 'power-req-0001', replayed: true, status: 'accepted' } });
      expect(deviceFacts(state).map(fact => fact.event)).toEqual(['charging']);
    });
  });

  it('the zone call keeps the phone\'s locale', async () => {
    await withOwner('device-locale', async (_owner, state, post) => {
      expect((await post(APP_DEVICE_TIMEZONE_PATH, { timezone: 'Asia/Kolkata', locale: 'en-IN' })).status).toBe(200);
      expect(phoneLocale(state.storage.kv)).toBe('en-IN');
    });
  });

  it('withdrawing health model use, or health storage, deletes the kept sleep plan', async () => {
    await withOwner('device-sleep-plan', async (owner, state, post) => {
      await owner.setHealthModelUse(true);
      expect((await post(APP_DEVICE_SLEEP_PLAN_PATH, sleepPlan('plan-req-0001'))).status).toBe(200);
      expect(plans(state)).toBe(1);
      await owner.setHealthModelUse(false);
      expect(plans(state)).toBe(0);
      await owner.setHealthModelUse(true);
      expect((await post(APP_DEVICE_SLEEP_PLAN_PATH, sleepPlan('plan-req-0002'))).status).toBe(200);
      expect(plans(state)).toBe(1);
      await owner.healthStorageWithdrawn();
      expect(plans(state)).toBe(0);
    });
  });
});
