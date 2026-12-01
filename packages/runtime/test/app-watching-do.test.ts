import { watchingChangeV1Schema, watchingListV1Schema } from '../../contracts/src/app/watching';
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { OwnerDO } from '../src/channels/owner-do';
import { handleApp } from '../src/channels/app-api';
import { LOOP_DUE_PREFIX } from '../src/tasks/loop-jobs';

// The watching list through the app's own route, signed in, on the one loop: Waldo's follow-up is listed, the owner moves it,
// and the loop's due wake follows to the new time. Synthetic owner, titles and times only.
it('lists Waldo\'s own follow-up to a signed-in app and a move re-arms its one-loop due wake', async () => {
  const name = `watching-app-owner-${crypto.randomUUID()}`, stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name));
  await runInDurableObject(stub, async (_unused, state) => {
    const DIRECTORY = 'https://watching.fixture.invalid', OWNER = '10000000-0000-0000-0000-0000000000b7', AUTH = '20000000-0000-0000-0000-0000000000b7', EMAIL = 'owner@example.test';
    let hash: string | undefined, live = false; const created = new Date().toISOString(), expires = Date.now() + 3_600_000;
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.origin !== DIRECTORY) return Response.json({ ok: true });
      const a = JSON.parse(String(init?.body ?? '{}'));
      if (url.pathname === '/auth/v1/otp') return Response.json({});
      if (url.pathname === '/auth/v1/verify') return Response.json({ user: { id: AUTH, email: EMAIL } });
      const fn = url.pathname.split('/').at(-1)!;
      if (fn === 'console_auth_throttle') return Response.json(true);
      if (fn === 'signin_allowed') return Response.json(a.p_email === EMAIL);
      if (fn === 'owner_for_auth') return Response.json(a.p_auth_user === AUTH ? name : null);
      if (fn === 'console_session_open') { hash = a.p_session_hash; live = true; return Response.json(true); }
      if (fn === 'console_session_touch') return Response.json(live && a.p_session_hash === hash);
      if (fn === 'console_session_inventory') return Response.json(live && a.p_do_name === name ? [{ session: hash, created_at: created, last_seen_at: created, expires_at: new Date(Date.parse(created) + 12 * 60 * 60_000).toISOString(), rotated_to: null, signed_in_at: created }] : []);
      if (fn === 'owner_runtime_authority') return Response.json(a.p_do_name === name ? { owner_id: OWNER, auth_user_id: AUTH, do_name: name, state_version: 0, admission_revision: '1' } : null);
      if (fn === 'app_session_authority') return Response.json(live && a.p_do_name === name && a.p_session_hash === hash ? { owner_id: OWNER, do_name: name, session_hash: hash, state_version: 0, admission_revision: '1', expires_at: expires } : null);
      if (fn === 'workspace_owner_binding') return Response.json({ owner_id: OWNER, environment: 'staging', namespace: 'watching-app-owner', do_name: name, do_id: state.id.toString(), state_version: 0, mapping_version: 1 });
      if (fn === 'health_context_read') return Response.json({ context: null, previous: null });
      if (fn === 'health_plane') return Response.json(null);
      throw Error(`Unlisted fixture RPC ${fn}`);
    });
    const settings = { ...env, OPENAI_API_KEY: 'synthetic-model-key', WALDO_OWNER_TELEGRAM_ID: undefined, COMMON_OWNER_TASKS: '0', COMMON_BROWSER_REGISTRATION: undefined, BROWSER: undefined,
      WALDO_ENVIRONMENT: 'staging', WALDO_OWNER_DO_NAMESPACE: 'watching-app-owner', WALDO_OWNER_TIMEZONE: 'UTC', SUPABASE_PROJECT_URL: DIRECTORY, SUPABASE_PUBLISHABLE_KEY: 'fictional-public-key',
      WALDO_ROUTER_HMAC_SECRET: 'fictional-watching-router-secret-000000000', RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: true }) }, ONE_LOOP: '1', MODEL_SET_WAKES: '1' };
    const instance = new OwnerDO(state, settings as never);
    state.storage.kv.put('do_name', name); state.storage.kv.put('origin', 'https://app.fixture.invalid'); state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const routed = { ...settings, OWNER_DO: { idFromName: (n: string) => env.OWNER_DO!.idFromName(n), get: () => ({ fetch: (r: Request) => instance.fetch(r) }) } } as never;
    const app = async (path: string, body?: unknown, credential?: string) => {
      const response = await handleApp(new Request(`https://app.fixture.invalid/app/v1${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), routed);
      expect(response).not.toBeNull(); return response!;
    };
    const armed = () => state.storage.sql.exec<{ id: string }>("SELECT id FROM loop_timer_notes WHERE status = 'armed' AND substr(id, 1, ?) = ?", LOOP_DUE_PREFIX.length, LOOP_DUE_PREFIX).toArray().map(row => row.id);
    try {
      expect((await app('/watching')).status).toBe(401);
      expect((await app('/auth/code', { email: EMAIL })).status).toBe(200);
      const credential = (await (await app('/auth/verify', { email: EMAIL, code: '123456' })).json() as { credential: string }).credential;

      const runtime = (instance as unknown as { setup(channel: string): { ready: Promise<unknown>; loops: { open(args: unknown, by: unknown): { id: string } } } }).setup('app');
      await runtime.ready;
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const loop = runtime.loops.open({ title: 'Check the evening gym block', due: `${tomorrow}T19:20`, note: 'Did the 18:00 block happen?' }, { origin: 'waldo', taint: null, chainDepth: 1 });
      await vi.waitFor(() => expect(armed()).toEqual([`${LOOP_DUE_PREFIX}${loop.id}@${tomorrow}T19:20`]), { timeout: 5_000, interval: 20 });

      const listed = watchingListV1Schema.parse(await (await app('/watching', undefined, credential)).json()).items;
      expect(listed).toEqual([{ id: listed[0]!.id, title: 'Check the evening gym block', why: 'Did the 18:00 block happen?', due_at: `${tomorrow}T19:20:00.000Z`, source: 'planning', from_outside: false }]);

      const moved = await app('/watching/move', { request_id: 'watch_move_0001', id: listed[0]!.id, due_at: `${tomorrow}T21:00:00Z` }, credential);
      expect(moved.status).toBe(200);
      expect(watchingChangeV1Schema.parse(await moved.json())).toMatchObject({ state: 'moved', due_at: `${tomorrow}T21:00:00.000Z` });
      await vi.waitFor(() => expect(armed()).toEqual([`${LOOP_DUE_PREFIX}${loop.id}@${tomorrow}T21:00`]), { timeout: 5_000, interval: 20 });

      expect((await app('/watching/close', { request_id: 'watch_close_0001', id: listed[0]!.id }, credential)).status).toBe(200);
      await vi.waitFor(() => expect(armed()).toEqual([]), { timeout: 5_000, interval: 20 });
      expect(watchingListV1Schema.parse(await (await app('/watching', undefined, credential)).json()).items).toEqual([]);
    } finally { fetcher.mockRestore(); await state.storage.deleteAlarm(); }
  });
});
