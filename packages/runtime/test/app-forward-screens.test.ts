import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { appSyncHandshakeV1Schema, APP_SYNC_SOCKET_PATH } from '../../contracts/src/app/sync';
import { OwnerDO } from '../src/channels/owner-do';
import { handleApp } from '../src/channels/app-api';
import { OUTPUT_APP_PATHS } from '../src/output/owner-output';
import { SCREEN_APP_PATHS } from '../src/output/screen-routes';

// The owner object's screen and output routes (What Waldo knows, skills, running work, pause, Form, onboarding progress, the first
// report, the sync handshake and socket, activity, cards) are reachable from a signed-in app through the public Worker, every
// method the owner object answers; a path the app API does not serve stays 404 there, and a signed-out request is refused
// before anything is forwarded. Synthetic owner only.
it('a signed-in app reaches every screen and output route, the sync socket upgrades, and nothing else is forwarded', async () => {
  const name = `screens-app-owner-${crypto.randomUUID()}`, stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name));
  await runInDurableObject(stub, async (_unused, state) => {
    const reached: string[] = [];
    const DIRECTORY = 'https://screens.fixture.invalid', OWNER = '10000000-0000-0000-0000-0000000000c8', AUTH = '20000000-0000-0000-0000-0000000000c8', EMAIL = 'owner@example.test';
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
      if (fn === 'workspace_owner_binding') return Response.json({ owner_id: OWNER, environment: 'staging', namespace: 'screens-app-owner', do_name: name, do_id: state.id.toString(), state_version: 0, mapping_version: 1 });
      if (fn === 'health_context_read') return Response.json({ context: null, previous: null });
      if (fn === 'health_plane') return Response.json(null);
      throw Error(`Unlisted fixture RPC ${fn}`);
    });
    const settings = { ...env, OPENAI_API_KEY: 'synthetic-model-key', WALDO_OWNER_TELEGRAM_ID: undefined, COMMON_OWNER_TASKS: '0', COMMON_BROWSER_REGISTRATION: undefined, BROWSER: undefined,
      WALDO_ENVIRONMENT: 'staging', WALDO_OWNER_DO_NAMESPACE: 'screens-app-owner', WALDO_OWNER_TIMEZONE: 'UTC', SUPABASE_PROJECT_URL: DIRECTORY, SUPABASE_PUBLISHABLE_KEY: 'fictional-public-key',
      WALDO_ROUTER_HMAC_SECRET: 'fictional-screens-router-secret-0000000000', RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: true }) } };
    const instance = new OwnerDO(state, settings as never);
    state.storage.kv.put('do_name', name); state.storage.kv.put('origin', 'https://app.fixture.invalid'); state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const routed = { ...settings, OWNER_DO: { idFromName: (n: string) => env.OWNER_DO!.idFromName(n), get: () => ({ fetch: (r: Request) => { reached.push(`${r.method} ${new URL(r.url).pathname}`); return instance.fetch(r); } }) } } as never;
    const app = async (path: string, body?: unknown, credential?: string, headers: Record<string, string> = {}) => {
      const response = await handleApp(new Request(`https://app.fixture.invalid${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers, ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), routed);
      expect(response).not.toBeNull(); return response!;
    };
    try {
      const paths = [...SCREEN_APP_PATHS, ...OUTPUT_APP_PATHS].filter(path => path !== APP_SYNC_SOCKET_PATH);
      for (const path of paths) expect((await app(path)).status, `${path} signed out`).toBe(401);
      expect(reached).toEqual([]);
      expect((await app('/app/v1/auth/code', { email: EMAIL })).status).toBe(200);
      const credential = (await (await app('/app/v1/auth/verify', { email: EMAIL, code: '123456' })).json() as { credential: string }).credential;

      for (const path of paths) {
        await app(path, undefined, credential);
        await app(path, {}, credential);
        expect(reached, path).toEqual(expect.arrayContaining([`GET ${path}`, `POST ${path}`]));
      }
      expect((await app('/app/v1/knows', undefined, credential)).status).toBe(200);
      expect(appSyncHandshakeV1Schema.parse(await (await app('/app/v1/sync/handshake', undefined, credential, { 'x-waldo-app-contract': 'health=1' })).json()).contracts.find(c => c.contract === 'health')?.state).toBe('behind');
      expect(await (await app('/app/v1/onboarding/first-report', undefined, credential)).json()).toEqual({ error: 'not_taken_yet' });

      const socket = await app(APP_SYNC_SOCKET_PATH, undefined, credential, { upgrade: 'websocket' });
      expect(socket.status).toBe(101);
      expect(socket.webSocket).not.toBeNull();
      socket.webSocket!.accept(); socket.webSocket!.close(1000);
      expect((await app(APP_SYNC_SOCKET_PATH, undefined, credential)).status).toBe(426);

      const before = reached.length;
      const unknown = await app('/app/v1/knows-everything', undefined, credential);
      expect(unknown.status).toBe(404);
      expect(reached).toHaveLength(before);
    } finally { fetcher.mockRestore(); }
  });
});
