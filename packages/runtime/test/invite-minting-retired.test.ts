import { describe, expect, it, vi } from 'vitest';
import { adminAction } from '../src/channels/dashboard-admin';
import { ownerControlsAction, type OwnerControlsDeps } from '../src/channels/dashboard-owner-controls';
import { consoleAuth } from '../src/identity/console-auth';

// Sign-up is open and starts in the app, so no surface mints an invite code. A retired action is answered exactly as
// an action that never existed, and reaches no directory call.
const env = { SUPABASE_PROJECT_URL: 'https://db.test', SUPABASE_PUBLISHABLE_KEY: 'pub', WALDO_ROUTER_HMAC_SECRET: 'router' };
const MINTING = ['admin_invite', 'issue_member_invite'];
const answer = async (response: Response) => ({ status: response.status, body: await response.text() });
const minted = (urls: readonly string[]) => urls.filter(url => MINTING.some(name => url.includes(`/rpc/${name}`)));

describe('retired invite minting', () => {
  it('the dashboard admin route answers invite.create as an unknown action and calls nothing', async () => {
    const fetcher = vi.fn(async () => Response.json(true));
    const post = (action: string) => adminAction(new Request('https://w.test/console/action', { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams({ action, csrf: 'csrf', value: 'new@test.invalid' }) }), 'csrf', consoleAuth(env, fetcher as typeof fetch), 'owner');
    const retired = await answer(await post('invite.create'));
    expect(retired).toEqual(await answer(await post('nope.nope')));
    expect(retired.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('owner controls answer invite.member as an unknown action, write no receipt and call nothing', async () => {
    const fetcher = vi.fn(async () => Response.json([]));
    const put = vi.fn(async () => {});
    const deps = { owner: 'trusted-owner', csrf: 'csrf', expires: Date.now() + 60_000, auth: consoleAuth(env, fetcher as typeof fetch),
      sessions: async () => [{ csrf: 'csrf', expires: Date.now() + 60_000 }], store: { get: async () => undefined, put },
      purgeOwnerFiles: async () => true, eraseOwnerStorage: async () => {} } as unknown as OwnerControlsDeps;
    const post = (action: string) => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ csrf: 'csrf', action, value: 'friend@test.invalid', view: 'invites', revision: 'r', request_id: 'request-00001' })) form.set(key, value);
      return ownerControlsAction(form, deps);
    };
    const retired = await answer(await post('invite.member'));
    expect(retired).toEqual(await answer(await post('nope.nope')));
    expect(retired.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('the owner DO answers both retired actions on every console action path as it answers an unknown one', async () => {
    const { env: bindings } = await import('cloudflare:workers'); const { runInDurableObject } = await import('cloudflare:test');
    const { consoleAccess } = await import('../src/channels/console');
    const { OWNER_CONTROLS_ACTION_PATH } = await import('../src/channels/dashboard-owner-controls');
    const stub = bindings.OWNER_DO!.get(bindings.OWNER_DO!.idFromName('invite-minting-retired'));
    const token = await runInDurableObject(stub, (_instance, state) => consoleAccess(state.storage).grant());
    const cookie = `waldo_console=${token}`;
    await runInDurableObject(stub, async (instance, state) => {
      const host = instance as unknown as { env: Record<string, unknown>; fetch: (r: Request) => Promise<Response> };
      Object.assign(host.env, env, { TELEGRAM_BOT_TOKEN: '123:synthetic', OPENAI_API_KEY: 'synthetic-key' });
      state.storage.kv.put('do_name', 'invite-minting-retired'); await state.storage.put('origin', 'https://w.test');
      const session = await consoleAccess(state.storage).session(token);
      const original = globalThis.fetch; const urls: string[] = [];
      globalThis.fetch = async (input) => { urls.push(String(input instanceof Request ? input.url : input)); return Response.json(true); };
      try {
        const post = (path: string, accept: string | null, action: string, view?: string) => host.fetch(new Request(`https://w.test${path}`, {
          method: 'POST', headers: { cookie, 'sec-fetch-site': 'same-origin', ...(accept ? { accept } : {}) },
          body: new URLSearchParams({ csrf: session!.csrf, action, value: 'friend@test.invalid', ...(view ? { view, revision: 'r', request_id: 'request-00001' } : {}) }),
        }));
        for (const action of ['invite.create', 'invite.member']) {
          for (const [path, accept, view] of [['/console/action', null], ['/console/action', 'application/json'], [OWNER_CONTROLS_ACTION_PATH, 'application/json', 'invites']] as const) {
            const retired = await answer(await post(path, accept, action, view));
            expect(retired, `${action} ${path} ${accept}`).toEqual(await answer(await post(path, accept, 'nope.nope', view)));
            expect(retired.status, `${action} ${path} ${accept}`).toBeLessThan(500);
            expect(retired.body).not.toMatch(/[A-HJ-NP-Z2-9]{20}/);
          }
        }
        expect(minted(urls)).toEqual([]);
      } finally { globalThis.fetch = original; }
    });
  });
});
