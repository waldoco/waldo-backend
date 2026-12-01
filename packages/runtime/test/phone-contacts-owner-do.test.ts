import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';

// The owner's phone contacts through the real owner object: the app's consent route is served only with PHONE_CONTEXT on, and
// a consent the owner grants is what the object then reports back. Synthetic ids only.
const { OwnerDO } = await import('../src/channels/owner-do');
const OWNER_ID = '7d3e1f2a-4b5c-4d6e-8f70-1a2b3c4d5e6f';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_heartbeat' || fn === 'assert_channel_presence') return Response.json(true);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const withOwner = (name: string, phoneContext: '0' | '1', work: (ask: (path: string, body?: unknown) => Promise<Response>) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (instance, state) => {
    const poolAlarm = vi.spyOn(instance as InstanceType<typeof OwnerDO>, 'alarm').mockResolvedValue(undefined);
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, PHONE_CONTEXT: phoneContext } as never);
    const headers = { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' };
    const ask = (path: string, body?: unknown) => owner.fetch(new Request(`https://owner.invalid/app/v1/phone-context/${path}`, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) }));
    try { await work(ask); } finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); }
  });
const grant = (purpose: 'storage_compute' | 'model_processing', request_id: string) => ({ request_id, source: 'contacts', purpose, action: 'grant', version: 1, expected_epoch: 0 });

describe('the phone contacts route on the owner object', () => {
  it('with PHONE_CONTEXT on, a consent the owner grants is stored and read back', async () => {
    await withOwner('phone-contacts-on', '1', async ask => {
      expect((await ask('consent', grant('storage_compute', 'grant-store-0001'))).status).toBe(200);
      const read = await ask('consents');
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ consents: expect.arrayContaining([expect.objectContaining({ purpose: 'storage_compute', status: 'granted' })]) });
      expect((await ask('nowhere', {})).status).toBe(404);
    });
  });

  it('with PHONE_CONTEXT off, the route is not there and nothing is stored', async () => {
    await withOwner('phone-contacts-off', '0', async ask => {
      expect((await ask('consent', grant('storage_compute', 'grant-store-0002'))).status).toBe(404);
      expect((await ask('consents')).status).toBe(404);
    });
  });
});
