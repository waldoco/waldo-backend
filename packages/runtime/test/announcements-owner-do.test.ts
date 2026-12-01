import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announcementPassKey, ANNOUNCEMENTS_CHECKED_KEY, ANNOUNCEMENTS_RETRY_KEY } from '../src/channels/announcements';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { MAIL_ONLY_GOOGLE } from './helpers/google-grant';

// What's new, end to end in the owner object: the directory's announcements, the owner's switches and settings, the fact each
// new one becomes for the loop, what the owner's own turn carries and the outcome reports. A fake gateway stands in for the model.
const CARD_TEXT = 'Your morning is clear until noon.';
const model = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    model.requests.push(JSON.stringify(request.request));
    return { ok: true as const, data: { model: request.request.model, text: CARD_TEXT, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '4a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const FAMILY = { id: 'family', release: 'r1', title: 'Family coordination', shipped: 'Waldo can now coordinate plans with your family\'s Waldo.', why: 'Plans with family take less back and forth.',
  capability: 'TRUSTED_COORDINATION', requires: [] as string[], live: true, created_at: '2026-11-08T00:00:00Z' };
const wire = { feed: [FAMILY] as unknown[], reports: [] as string[], feeds: 0, telegramSent: 0, feedFails: false };

beforeEach(() => {
  model.requests = [];
  wire.feed = [FAMILY]; wire.reports = []; wire.feeds = 0; wire.telegramSent = 0; wire.feedFails = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'announcements_for') { wire.feeds += 1; return wire.feedFails ? Response.json({ code: 'PGRST202' }, { status: 404 }) : Response.json(wire.feed); }
    if (fn === 'announcement_report') { wire.reports.push(`${asked.p_id}:${asked.p_outcome}`); return Response.json(true); }
    if (fn === 'health_log_recent') return Response.json([]);
    if (fn === 'health_context_read' || fn === 'assert_channel_presence') return Response.json(fn === 'assert_channel_presence' ? true : null);
    if (fn === 'set_owner_settings') return Response.json(true);
    if (url.startsWith('https://api.telegram.org/')) { wire.telegramSent += 1; return Response.json({ ok: true, result: { message_id: 1, chat: { id: 7 } } }); }
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

type Owner = Readonly<{ fetch(request: Request): Promise<Response>; alarm(): Promise<void>; setup(channel: string): { ready: Promise<unknown>; announcementPass(): Promise<void>; ledger(): Promise<string> } }>;
type Config = Readonly<{ switches?: Record<string, string>; release?: string; off?: boolean; whatsNewChars?: string }>;

const CLOCK_UTC = '12:00:00';
const withOwner = async <T>(name: string, run: (owner: (config?: Config) => Owner, state: DurableObjectState) => Promise<T>): Promise<T> => {
  const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name));
  return runInDurableObject(stub, async (instance, state) => {
    // An unasked message may go only inside the owner's day, from the Brief to the Close (21:30 by default). The clock is held
    // at CLOCK_UTC on the run's own date, still ticking, so a run at any hour sees the day each case sets up.
    const realNow = Date.now, shift = Date.parse(`${new Date(realNow()).toISOString().slice(0, 10)}T${CLOCK_UTC}Z`) - realNow();
    Date.now = () => realNow() + shift;
    const poolAlarm = vi.spyOn(instance as InstanceType<typeof OwnerDO>, 'alarm').mockResolvedValue(undefined);
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name);
    state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC');
    state.storage.kv.put('timezone_confirmed', true);
    await state.storage.put('google:accounts', MAIL_ONLY_GOOGLE);
    const owner = (config: Config = {}) => new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TELEGRAM_ID: undefined,
      WALDO_ENVIRONMENT: 'staging', WALDO_RELEASE: config.release ?? 'r1', WHATS_NEW: config.off ? '0' : '1', WALDO_SWITCHES: JSON.stringify(config.switches ?? { TRUSTED_COORDINATION: '1' }),
      ...(config.whatsNewChars ? { WALDO_WHATS_NEW_CHARS: config.whatsNewChars } : {}) } as never) as unknown as Owner;
    try { return await run(owner, state); } finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); Date.now = realNow; }
  });
};

const stateOf = (state: DurableObjectState) => Object.fromEntries(state.storage.sql.exec<{ id: string; state: string }>('SELECT id, state FROM announcements').toArray().map(row => [row.id, row.state]));
// The announcement facts the owner's inbox holds for the loop, by announcement id.
const facts = (state: DurableObjectState) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'inbox_facts'").one().n === 0 ? []
  : state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE dedupe_key LIKE 'announcement:%' ORDER BY seq").toArray()
  .map(row => (JSON.parse(row.body) as { announcement_id: string }).announcement_id);
// Outcome reports leave off the owner's chain; this lets them land before a test reads them.
const reported = () => new Promise(resolve => setTimeout(resolve, 50));

// The owner's own turn: one message in the app's main chat, answered through the app inbox.
const ownerSays = async (owner: Owner, state: DurableObjectState, name: string, text: string) => {
  const headers = { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' };
  const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers, body: JSON.stringify({ client_message_id: `client-${name}`, text }) }));
  expect(sent.status).toBe(202);
  const { message_id: id } = await sent.json() as { message_id: string };
  await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
};
// The what's-new section of the model request that answered `text`, as sent: the fenced copy's length and what it listed.
const whatsNewIn = (text: string) => {
  const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
  const request = model.requests.map(sent => JSON.parse(sent) as unknown).find(sent => strings(sent).some(part => part.includes(text)));
  if (!request) throw new Error('no model request answered the owner');
  const prompt = strings(request).find(part => part.includes("What's new: capabilities"));
  if (!prompt) return null;
  const fence = prompt.indexOf('\n\n[', prompt.indexOf("What's new: capabilities")), open = prompt.indexOf('"', fence);
  let close = open + 1;
  while (prompt[close] !== '"') close += prompt[close] === '\\' ? 2 : 1;
  return { chars: close + 1 - fence, listed: JSON.parse(JSON.parse(prompt.slice(open, close + 1)) as string) as { id: string; what_shipped?: string }[] };
};

describe('what\'s new in the owner object', () => {
  it('golden: with the switch on, the release wake writes one fact for the loop and records it offered; a second release adds none', async () => {
    await withOwner('announce-golden', async (owner, state) => {
      const first = owner();
      await first.setup('app').ready;
      await first.setup('app').announcementPass();
      await reported();
      expect([facts(state), stateOf(state), state.storage.kv.get(ANNOUNCEMENTS_CHECKED_KEY), wire.reports]).toEqual([['family'], { family: 'card' }, announcementPassKey('r1', Date.now()), ['family:eligible']]);
      const body = state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE dedupe_key = 'announcement:family'").one().body;
      expect(JSON.parse(body)).toEqual({ kind: 'announcement', announcement_id: 'family', title: FAMILY.title, why: FAMILY.why });
      const next = owner({ release: 'r2' });
      await next.setup('app').announcementPass();
      expect([facts(state), wire.feeds, state.storage.kv.get(ANNOUNCEMENTS_CHECKED_KEY)]).toEqual([['family'], 2, announcementPassKey('r2', Date.now())]);
    });
    expect(wire.telegramSent).toBe(0);
  });

  it('the first alarm of a release runs the pass on its own, and a later alarm of the same release does not ask the directory again', async () => {
    await withOwner('announce-alarm', async (owner, state) => {
      const runtime = owner();
      await runtime.alarm();
      await runtime.alarm();
      expect([wire.feeds, facts(state), stateOf(state)]).toEqual([1, ['family'], { family: 'card' }]);
    });
  });

  it('with WHATS_NEW off, no alarm asks the directory and nothing is offered', async () => {
    await withOwner('announce-feature-off', async (owner, state) => {
      const runtime = owner({ off: true });
      await runtime.alarm();
      await runtime.setup('app').announcementPass();
      expect([wire.feeds, facts(state), stateOf(state)]).toEqual([0, [], {}]);
    });
  });

  it('a directory that cannot answer leaves the release open and is asked again an hour later, not on every wake', async () => {
    wire.feedFails = true;
    await withOwner('announce-retry', async (owner, state) => {
      const runtime = owner();
      await runtime.alarm(); await runtime.alarm(); await runtime.alarm();
      expect([wire.feeds, state.storage.kv.get(ANNOUNCEMENTS_CHECKED_KEY)]).toEqual([1, undefined]);
      state.storage.kv.put(ANNOUNCEMENTS_RETRY_KEY, Date.now() - 1);
      wire.feedFails = false;
      await runtime.alarm(); await runtime.alarm();
      expect([wire.feeds, stateOf(state)]).toEqual([2, { family: 'card' }]);
    });
  });

  it('with the switch off nothing is offered or kept, the owner is reported not live, and the next release looks again', async () => {
    await withOwner('announce-off', async (owner, state) => {
      await owner({ switches: { TRUSTED_COORDINATION: '0' } }).setup('app').announcementPass();
      await reported();
      expect([facts(state), stateOf(state), wire.reports]).toEqual([[], {}, ['family:not_live']]);
      await owner({ release: 'r2' }).setup('app').announcementPass();
      expect([facts(state), stateOf(state)]).toEqual([['family'], { family: 'card' }]);
    });
  });

  it('a capability that is not a declared switch is never live, even when an env var of that name is set', async () => {
    wire.feed = [{ ...FAMILY, capability: 'TELEGRAM_BOT_TOKEN' }];
    await withOwner('announce-undeclared', async (owner, state) => {
      await owner().setup('app').announcementPass();
      await reported();
      expect([facts(state), stateOf(state), wire.reports]).toEqual([[], {}, ['family:not_live']]);
    });
  });

  it('an owner who said "no more feature news" is offered nothing', async () => {
    await withOwner('announce-opted-out', async (owner, state) => {
      const runtime = owner();
      await runtime.setup('app').ready;
      claimStore(state.storage.sql);
      state.storage.sql.exec('INSERT INTO proactivity (id, settings) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings',
        JSON.stringify({ quiet_start: null, quiet_end: null, volume: 'normal', feature_news: false }));
      await runtime.setup('app').announcementPass();
      await reported();
      expect([facts(state), stateOf(state), wire.reports]).toEqual([[], {}, ['family:opted_out']]);
    });
  });

  it('dry run: not yet live on staging, the owner is counted eligible and nothing is offered', async () => {
    wire.feed = [{ ...FAMILY, live: false }];
    await withOwner('announce-dry-run', async (owner, state) => {
      await owner().setup('app').announcementPass();
      await reported();
      expect([facts(state), stateOf(state), wire.reports]).toEqual([[], {}, ['family:eligible']]);
    });
  });

  it('two surfaces, offered once: a pass from a second surface finds it already offered and adds nothing', async () => {
    await withOwner('announce-two-surfaces', async (owner, state) => {
      const runtime = owner();
      await runtime.setup('app').announcementPass();
      state.storage.kv.delete(ANNOUNCEMENTS_CHECKED_KEY);
      await runtime.setup('telegram').announcementPass();
      expect([facts(state), stateOf(state)]).toEqual([['family'], { family: 'card' }]);
    });
  });

  it('the owner\'s own turn carries what was offered, within WALDO_WHATS_NEW_CHARS, and nothing once feature news is off', async () => {
    const asked = 'What is new in Waldo lately?';
    await withOwner('announce-owner-turn', async (owner, state) => {
      const runtime = owner();
      await runtime.setup('app').announcementPass();
      await ownerSays(runtime, state, 'announce-owner-turn', asked);
      expect(whatsNewIn(asked)?.listed).toEqual([{ id: 'family', title: FAMILY.title, what_shipped: FAMILY.shipped }]);
    });
    model.requests = [];
    await withOwner('announce-owner-turn-capped', async (owner, state) => {
      const runtime = owner({ whatsNewChars: '120' });
      await runtime.setup('app').announcementPass();
      await ownerSays(runtime, state, 'announce-owner-turn-capped', asked);
      const section = whatsNewIn(asked)!;
      expect(section.chars).toBeLessThanOrEqual(120);
      expect(section.listed.some(item => item.what_shipped)).toBe(false);
    });
    model.requests = [];
    await withOwner('announce-owner-turn-off', async (owner, state) => {
      const runtime = owner();
      await runtime.setup('app').announcementPass();
      state.storage.sql.exec('INSERT INTO proactivity (id, settings) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings',
        JSON.stringify({ quiet_start: null, quiet_end: null, volume: 'normal', feature_news: false }));
      await ownerSays(runtime, state, 'announce-owner-turn-off', asked);
      expect(whatsNewIn(asked)).toBeNull();
    });
  });
});
