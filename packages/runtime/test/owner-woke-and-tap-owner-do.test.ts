import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { HEALTH_RECOMPUTE_ID } from '../src/health/recompute';
import { inboxStore } from '../src/inbox/store';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';

// Through the real owner object: a night that ended reaches the loop as one owner_woke fact a morning, and the Form screen's
// port reads the stored row and asks the one recompute after a stored feel tap. The health plane is stubbed; no reading
// crosses it.
const { OwnerDO } = await import('../src/channels/owner-do');
const OWNER_ID = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const asked: string[] = [];

beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1] ?? '';
    asked.push(fn);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: body.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: body.p_do_name, session_hash: body.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'health_feel_add') return Response.json(1);
    return Response.json(null);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const withOwner = (name: string, work: (owner: InstanceType<typeof OwnerDO>, state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql); ensureSchema(state.storage);
    state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, ONE_LOOP: '1' } as never);
    try { await work(owner, state); } finally { await state.storage.deleteAlarm(); }
  });
type Runtime = { setup(channel: string): { healthSamples(cause?: string, woke?: boolean): Promise<void> } };

it('a night that ended is one owner_woke fact a morning for the loop; a reading with no wake adds none', async () => {
  await withOwner('owner-woke-fact', async (owner, state) => {
    const facts = () => inboxStore(state.storage.sql, Date.now).listSince(0, 50).facts.filter(fact => (fact.body as { event?: string }).event === 'owner_woke');
    await (owner as unknown as Runtime).setup('app').healthSamples('readings', false);
    expect(facts()).toEqual([]);
    await (owner as unknown as Runtime).setup('app').healthSamples('readings', true);
    await (owner as unknown as Runtime).setup('app').healthSamples('readings', true);
    expect(facts()).toHaveLength(1);
  });
});

it('a stored feel tap on the Form screen asks the one recompute', async () => {
  await withOwner('owner-feel-tap', async (owner, state) => {
    const recompute = () => state.storage.sql.exec<{ id: string }>('SELECT id FROM schedule WHERE id = ?', HEALTH_RECOMPUTE_ID).toArray();
    expect(recompute()).toEqual([]);
    const tapped = await owner.fetch(new Request('https://telegram-owner/app/v1/form/feel', { method: 'POST',
      headers: { 'x-waldo-do-name': 'owner-feel-tap', 'x-waldo-app-session-hash': 'e'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ request_id: 'feel-tap-1', value: 4 }) }));
    expect(tapped.status).toBeLessThan(300);
    expect(asked).toContain('health_feel_add');
    await vi.waitFor(() => expect(recompute()).toHaveLength(1), { timeout: 5_000, interval: 20 });
  });
});
