import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { backfillInstanceId, type BackfillParams } from '../src/inbox/backfill';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// The first-connect backfill through the owner object's Google consent finish under ONE_LOOP. Google, the directory and the
// Workflows binding are fakes; the binding refuses a second instance with the same id, as Workflows does. Every address,
// token and code is synthetic.
vi.mock('../src/channels/telegram-api', async load => ({ ...await load<typeof import('../src/channels/telegram-api')>(), createTelegramCaller: () => async () => { throw Error('No Telegram binding exists'); } }));
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a', EMAIL = 'connect-owner@example.test', NAME = 'backfill-connect-owner';
const AUTH = 'https://www.googleapis.com/auth/';
const SCOPES = [`${AUTH}calendar.events`, `${AUTH}gmail.readonly`, `${AUTH}gmail.send`, `${AUTH}gmail.compose`];
const NOW = Date.parse('2026-11-30T09:00:00Z');
const idToken = (claims: Record<string, unknown>) => `e30.${btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.sig`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600, scope: SCOPES.join(' '), id_token: idToken({ email: EMAIL }) });
    if (url.startsWith('https://www.googleapis.com/calendar/')) return Response.json({ items: [] });
    if (url.startsWith('https://gmail.googleapis.com/')) return Response.json({ messages: [], resultSizeEstimate: 0 });
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    if (fn === 'owner_runtime_authority') { const asked = JSON.parse(String(init?.body)) as { p_do_name: string }; return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' }); }
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    return Response.json(null);
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('a newly connected Google account under ONE_LOOP', () => {
  it('starts one backfill per kind its grant reads, and connecting the same account again starts none', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(NAME)), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', NAME);
      state.storage.kv.put('app_subject', String(appSubjectFor(NAME)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      await state.storage.put('origin', 'https://app.fixture.invalid');
      const made = new Map<string, BackfillParams>(), refused: string[] = [];
      const BACKFILL = { async create(options: Readonly<{ id: string; params: BackfillParams }>) {
        if (made.has(options.id)) { refused.push(options.id); throw new Error('instance.already_exists'); }
        made.set(options.id, options.params);
      } };
      const owner = new OwnerDO(state, { ...env, SUPABASE_PROJECT_URL: undefined, SUPABASE_PUBLISHABLE_KEY: undefined, WALDO_ROUTER_HMAC_SECRET: undefined,
        OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, ONE_LOOP: '1', OWNER_SURFACE_DEFAULT: '1',
        GOOGLE_CLIENT_ID: 'synthetic-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'synthetic-client-secret', WALDO_OAUTH_STATE_SECRET: 'synthetic-state-secret', BACKFILL } as never);
      const finish = (owner as unknown as { finishGoogle(input: Readonly<{ nonce: string; code: string }>): Promise<unknown> }).finishGoogle.bind(owner);
      const connect = async (nonce: string) => {
        const flows = (await state.storage.get<Record<string, unknown>>('google:consents')) ?? {};
        await state.storage.put('google:consents', { ...flows, [nonce]: { expires: Date.now() + 600_000, verifier: 'synthetic-verifier', redirect_uri: 'https://app.fixture.invalid/oauth/google/callback' } });
        await finish({ nonce, code: `synthetic-code-${nonce}` });
      };
      const ids = async () => [await backfillInstanceId({ do_name: NAME, account: EMAIL, kind: 'mail' }), await backfillInstanceId({ do_name: NAME, account: EMAIL, kind: 'calendar' })].sort();

      await connect('nonce-first');
      await vi.waitFor(() => expect(made.size).toBe(2));
      expect([...made.keys()].sort()).toEqual(await ids());
      expect([...made.values()].map(params => [params.kind, params.account, params.do_name]).sort()).toEqual([['calendar', EMAIL, NAME], ['mail', EMAIL, NAME]]);

      await connect('nonce-again');
      await vi.waitFor(() => expect(refused).toHaveLength(2));
      expect(made.size).toBe(2);
      expect(refused.sort()).toEqual(await ids());
      const logged = state.storage.sql.exec<{ ok: number }>("SELECT ok FROM trace_log WHERE hop = 'backfill_start'").toArray();
      expect(logged.map(row => row.ok)).toEqual([1, 1, 1, 1]);
    });
  });
});
