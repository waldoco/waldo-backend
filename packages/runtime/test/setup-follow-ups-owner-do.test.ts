import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { claimStore } from '../src/memory/claims';
import { SETUP_FOLLOW_UPS_ORIGIN } from '../src/tasks/profiles';
import { ensureSchema } from '../src/tracer/schema';

// A core setup answer saved through the owner object's own answers route queues one onboarding follow-ups job, so each answer
// can refine the profile and the next question. No model runs here: the job is only queued.
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '6d2a9f41-3c8e-4b7a-9e15-0f4c7b2a8d36';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };

beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    return Response.json(null);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('a core setup answer through the owner object queues one setup follow-ups job on the app', async () => {
  const name = 'setup-follow-ups-owner';
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql);
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    try {
      const saved = await owner.fetch(new Request('https://telegram-owner/app/v1/onboarding/answers', { method: 'POST',
        headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'c'.repeat(64), 'content-type': 'application/json', 'x-waldo-app-contract': 'onboarding=2' },
        body: JSON.stringify({ request_id: 'setup-follow-ups-1', day: { shape: 'focus', own_words: 'Mornings are for writing' }, matters: { picked: ['energy'], own_words: '' } }) }));
      expect(saved.status).toBe(200);
      const jobs = () => state.storage.sql.exec<{ origin: string; status: string; surface: string }>('SELECT origin, status, surface FROM task_jobs').toArray();
      await vi.waitFor(() => expect(jobs().filter(job => job.origin === SETUP_FOLLOW_UPS_ORIGIN)).toEqual([{ origin: SETUP_FOLLOW_UPS_ORIGIN, status: 'queued', surface: 'app' }]), { timeout: 5_000, interval: 20 });
    } finally { quiet.mockRestore(); await state.storage.deleteAlarm(); }
  });
});
