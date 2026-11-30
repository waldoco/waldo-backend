import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appControlProjectionV1Schema } from '../../contracts/src/app/controls';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { appSubjectFor } from '../src/channels/app-api';
import { redactConversationEntries } from '../src/channels/conversation-store';
import { dayPlanBook } from '../src/channels/day-cards';
import { traceBook } from '../src/channels/harness';
import { FORGOTTEN, claimStore } from '../src/memory/claims';
import { reminderBook } from '../src/channels/reminders';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';

// The app's day history names the Main chat row each card an older build delivered went to, with an excerpt of what the chat
// shows now.
const card = vi.hoisted(() => ({ text: 'Your morning is clear until noon.' }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    const content = request.request.messages.at(-1)?.content ?? '';
    const text = JSON.stringify(request).includes('Reminder due now') ? card.text : 'SKIP';
    return { ok: true, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '4b5c6d7e-8f90-4a1b-9c2d-3e4f5a6b7c8d';
const AT = Date.parse('2026-10-03T09:00:00Z');
const DAY_MS = 24 * 60 * 60_000;
const HASH = 'a'.repeat(64);
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const wire = { revoked: false };

beforeEach(() => {
  card.text = 'Your morning is clear until noon.';
  wire.revoked = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json(wire.revoked ? null : { owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'console_session_inventory') return Response.json([{ session: HASH, created_at: new Date(AT - 60_000).toISOString(), last_seen_at: new Date(AT).toISOString(), expires_at: new Date(AT - 60_000 + 12 * 60 * 60_000).toISOString(), rotated_to: null, signed_in_at: new Date(AT - 60_000).toISOString() }]);
    if (fn === 'health_log_recent') return Response.json([]);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'assert_channel_presence') return Response.json(false);
    return Response.json(true);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Owner = Readonly<{ setup(channel: string): { ready: Promise<unknown> }; fetch(request: Request): Promise<Response>; alarm(): Promise<void> }>;
type Ctx = { owner: Owner; state: DurableObjectState; name: string; clock: { now: number } };

// An app-only owner with nothing scheduled.
const appOwner = async (name: string, check: (ctx: Ctx) => Promise<void>) => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    const originalNow = Date.now, clock = { now: AT };
    Date.now = () => clock.now;
    try {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC',
        WALDO_OWNER_TELEGRAM_ID: undefined }) as unknown as Owner;
      await owner.setup('app').ready;
      state.storage.sql.exec('DELETE FROM schedule');
      await check({ owner, state, name, clock });
    } finally { Date.now = originalNow; await state.storage.deleteAlarm(); }
  });
};
const YESTERDAY = new Date(AT - DAY_MS).toISOString().slice(0, 10);
const BRIEF_AT = AT - DAY_MS;
// Yesterday's Brief as an older build left it: a real Main chat row Waldo wrote outside a turn (a reminder, through the real
// alarm), and the day_plan delivery record that build kept for its Brief. The clock is back at AT when it returns.
const pastBrief = async (ctx: Ctx) => {
  const { owner, state, clock } = ctx;
  clock.now = BRIEF_AT;
  await reminderBook(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), { timezone: 'UTC', now: () => new Date(BRIEF_AT - 3_600_000) }, () => 'rem-past-brief')
    .set({ note: 'call Sam', at: new Date(BRIEF_AT - 30 * 60_000).toISOString().slice(0, 16), repeat: 'none' });
  state.storage.kv.put('owner_alarm_last_v1', 1);
  await owner.alarm();
  const [row] = await chatRows(ctx);
  expect(row?.text).toBe(card.text);
  const book = dayPlanBook(state.storage.sql);
  book.delivered(YESTERDAY, 'card:brief', row!.id, BRIEF_AT);
  book.sent(YESTERDAY, 'card:brief');
  clock.now = AT;
  return row!;
};
const headers = (name: string) => ({ 'x-waldo-do-name': name, 'x-waldo-app-session-hash': HASH });
// Yesterday in the days view, as the app reads it.
const yesterdayRead = async ({ owner, name }: Ctx) => {
  const response = await owner.fetch(new Request(`https://telegram-owner/app/v1/controls?view=days&date=${YESTERDAY}`, { headers: { ...headers(name), 'x-waldo-app-contract': 'controls=6' } }));
  const body = response.status === 200 ? appControlProjectionV1Schema.parse(await response.json()) : null;
  if (body && body.view !== 'days') throw Error(`unexpected view ${body.view}`);
  const cards = body ? (body.data as { cards: { id: string; latest?: { message_id: string; delivered_at: number; excerpt: string } | null }[] }).cards : [];
  return { status: response.status, cards: Object.fromEntries(cards.map(row => [row.id, row])) };
};
const chatRows = async ({ owner, name }: Ctx) => {
  const response = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main', { headers: headers(name) }));
  return (await response.json() as { messages: { id: string; text: string }[] }).messages;
};
const witnessKey = async (state: DurableObjectState, rowId: string) =>
  [...(await state.storage.list({ prefix: 'canonical-owner-v1:' })).keys()].find(key => key.endsWith(`:witness:${rowId}`))!;

it('a long card is cut to 280 units, and a cut never splits a character in two', async () => {
  card.text = `${'a'.repeat(279)}\u{1F305} and the rest of a long morning.`;
  await appOwner('card-latest-long', async ctx => {
    await pastBrief(ctx);
    expect((await yesterdayRead(ctx)).cards['card:brief']?.latest?.excerpt).toBe('a'.repeat(279));
  });
  card.text = 'b'.repeat(400);
  await appOwner('card-latest-long-plain', async ctx => {
    await pastBrief(ctx);
    expect((await yesterdayRead(ctx)).cards['card:brief']?.latest?.excerpt).toBe('b'.repeat(280));
  });
});

it('the excerpt is read from the row each time: a forgotten card shows the forgotten text, and a row that is gone names none', async () => {
  await appOwner('card-latest-forgotten', async ctx => {
    await pastBrief(ctx);
    await redactConversationEntries(ctx.state.storage, ['clear until noon'], FORGOTTEN);
    const excerpt = (await yesterdayRead(ctx)).cards['card:brief']?.latest?.excerpt;
    expect(excerpt).toContain(FORGOTTEN);
    expect(excerpt).not.toContain('clear until noon');
  });
  await appOwner('card-latest-gone', async ctx => {
    await pastBrief(ctx);
    ctx.state.storage.sql.exec("UPDATE day_plan SET delivered_message_id = 'scheduled-gone' WHERE card = 'card:brief'");
    expect((await yesterdayRead(ctx)).cards['card:brief']?.latest).toBeNull();
  });
});

it('when the chat cannot be read, the day still answers: the delivered card leaves latest out, and one fixed code is logged', async () => {
  await appOwner('card-latest-unreadable', async ctx => {
    const row = await pastBrief(ctx);
    const key = await witnessKey(ctx.state, row.id);
    const witness = (await ctx.state.storage.get<{ entry: { appPayload: string } }>(key))!;
    await ctx.state.storage.put(key, { ...witness, entry: { ...witness.entry, appPayload: 'not what the row says' } });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = await yesterdayRead(ctx);
    expect(read.status).toBe(200);
    expect('latest' in read.cards['card:brief']!).toBe(false);
    const lines = logged.mock.calls.map(call => String(call[0])).filter(line => line.includes('app_days'));
    expect(lines.map(line => JSON.parse(line))).toEqual([{ hop: 'app_days', ok: false, code: 'history_witness' }]);
    expect(lines.join('')).not.toContain(card.text);
  });
});

it('a session revoked while the chat is read fails the day read closed', async () => {
  await appOwner('card-latest-revoked', async ctx => {
    await pastBrief(ctx);
    const host = ctx.owner as unknown as { appMainChatShown(...args: unknown[]): Promise<unknown> };
    const original = host.appMainChatShown.bind(host);
    vi.spyOn(host, 'appMainChatShown').mockImplementation(async (...args) => { wire.revoked = true; return original(...args); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await yesterdayRead(ctx)).status).toBe(503);
  });
});
