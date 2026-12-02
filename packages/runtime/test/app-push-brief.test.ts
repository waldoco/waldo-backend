import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { appSubjectFor } from '../src/channels/app-api';
import { routerSignature } from '../src/identity/owner-directory';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { FINAL_OUTBOX_KEY, type FinalRecord } from '../src/channels/telegram-final-outbox';
import { reminderBook } from '../src/channels/reminders';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// A message Waldo writes to the owner's app chat outside a turn (here a due reminder) pushes one fixed line to their app devices,
// and only when it was written to the app.
const REMINDER_TEXT = 'Time to call Sam.';
const EXPO_TOKEN = 'ExponentPushToken[synthetic-fixture-token]';
const EXPO_ACCESS_TOKEN = 'synthetic-expo-access';
const INSTALLATION = '0f1e2d3c-4b5a-4968-8776-655443322110';
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    const sent = JSON.stringify(request.request);
    (globalThis as { asked?: string[] }).asked?.push(sent);
    const text = sent.includes('Reminder due now') ? REMINDER_TEXT : 'SKIP';
    return { ok: true, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '3a4b5c6d-7e8f-4a0b-8c1d-2e3f4a5b6c7d';
const AT = Date.parse('2026-10-03T09:00:00Z');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const wire = { expo: 'ok' as 'ok' | 'fails' | 'unregistered', pushes: [] as unknown[], targetsAsked: 0, retired: [] as Record<string, unknown>[], authorization: [] as (string | null)[], telegramSent: [] as { chat_id: number; text: string }[] };

beforeEach(() => {
  wire.expo = 'ok'; wire.pushes = []; wire.targetsAsked = 0; wire.retired = []; wire.authorization = []; wire.telegramSent = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'app_push_targets') {
      wire.targetsAsked += 1;
      return Response.json([{ installation_id: INSTALLATION, device_epoch: 4, token: EXPO_TOKEN }]);
    }
    if (fn === 'app_push_retire') { wire.retired.push(asked); return Response.json(true); }
    if (fn === 'health_log_recent') return Response.json([]);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (url === 'https://exp.host/--/api/v2/push/send') {
      wire.pushes.push(JSON.parse(String(init?.body)));
      wire.authorization.push(new Headers(init?.headers).get('authorization'));
      if (wire.expo === 'fails') throw new Error('network down');
      return Response.json({ data: [wire.expo === 'unregistered' ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: 'ticket-1' }] });
    }
    if (url.startsWith('https://api.telegram.org/')) {
      if (url.endsWith('/sendMessage')) { const sent = JSON.parse(String(init?.body)) as { chat_id: number; text: string }; wire.telegramSent.push({ chat_id: sent.chat_id, text: sent.text }); }
      return Response.json({ ok: true, result: { message_id: 1, chat: { id: 7 } } });
    }
    return Response.json(true);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

type Owner = Readonly<{ setup(channel: string): { ready: Promise<unknown> }; fetch(request: Request): Promise<Response>; alarm(): Promise<void> }>;

// An owner bound to the app, or to Telegram only, with a reminder due now and nothing else scheduled.
const reminderFires = async (name: string, surface: 'app' | 'telegram', check: (owner: Owner, state: DurableObjectState) => Promise<void>, configured = true) => {
  const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name));
  await runInDurableObject(stub, async (_instance, state) => {
    const originalNow = Date.now;
    Date.now = () => AT;
    try {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name);
      if (surface === 'app') state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      else state.storage.kv.put('telegram_subject', '7');
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC',
        WALDO_OWNER_TELEGRAM_ID: undefined, EXPO_ACCESS_TOKEN: configured ? EXPO_ACCESS_TOKEN : undefined }) as unknown as Owner;
      await owner.setup(surface).ready;
      state.storage.sql.exec('DELETE FROM schedule');
      await remind(state, 'rem-1', AT - 30 * 60_000);
      state.storage.kv.put('owner_alarm_last_v1', 1);
      await owner.alarm();
      await check(owner, state);
    } finally { Date.now = originalNow; await state.storage.deleteAlarm(); }
  });
};
const remind = (state: DurableObjectState, id: string, at: number) =>
  reminderBook(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), { timezone: 'UTC', now: () => new Date(at - 30 * 60_000) }, () => id)
    .set({ note: 'call Sam', at: new Date(at).toISOString().slice(0, 16), repeat: 'none' });
const appChat = async (owner: Owner, name: string) => {
  const response = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main', { headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64) } }));
  return (await response.json() as { messages: { text: string }[] }).messages.map(message => message.text);
};
const pushLog = (state: DurableObjectState) => state.storage.sql.exec<{ ok: number; note: string | null }>("SELECT ok, note FROM trace_log WHERE hop = 'app_push'").toArray();

// Waldo writes to the app chat outside a turn and pushes one fixed line that opens Main chat, under the project's access token.
const MESSAGE_PUSH = [{ to: EXPO_TOKEN, body: 'Waldo has a new message for you', data: { trigger: 'event' }, sound: 'default' }];

// The always-on app sync adds one silent content-available nudge (no text, no health) ahead of the visible line.
const SYNC_PUSH = [{ to: EXPO_TOKEN, _contentAvailable: true, priority: 'normal', data: { waldo_sync: 1, seq: 1, topics: ['activity', 'chat'] } }];
const visible = () => wire.pushes.filter(batch => (batch as { body?: string }[]).some(push => push.body !== undefined));

it('a message Waldo writes to the app chat outside a turn pushes one fixed line that opens Main chat', async () => {
  await reminderFires('push-message-app', 'app', async (owner, state) => {
    expect(await appChat(owner, 'push-message-app')).toEqual([REMINDER_TEXT]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(wire.pushes).toEqual([SYNC_PUSH, MESSAGE_PUSH]);
    expect(wire.authorization).toEqual([`Bearer ${EXPO_ACCESS_TOKEN}`, `Bearer ${EXPO_ACCESS_TOKEN}`]);
    expect(pushLog(state)).toEqual([{ ok: 1, note: expect.stringMatching(/^sent\b/) }]);
  });
});

it('a message written straight into the app chat is recorded once as delivered there, and the next run reads it without its words', async () => {
  await reminderFires('sent-message-app', 'app', async (owner, state) => {
    expect(await appChat(owner, 'sent-message-app')).toEqual([REMINDER_TEXT]);
    const rows = [...state.storage.kv.list<Record<string, unknown>>({ prefix: 'send_outcome:' })].map(([, row]) => row);
    expect(rows).toEqual([{ id: expect.stringMatching(/^scheduled-/), kind: 'message', surface: 'app', at: AT, outcome: 'delivered', endedAt: AT }]);
    const ledger = await (owner as unknown as { setup(channel: string): { ledger(): Promise<string> } }).setup('app').ledger();
    expect(ledger).toContain('Messages Waldo sent first today');
    expect(ledger).toContain('\n- 09:00 message to the app: delivered');
    expect(ledger).not.toContain(REMINDER_TEXT);
  });
});

it('the owner\'s next turn reads what Waldo already sent today: the reminder reached the app', async () => {
  const asked: string[] = [];
  (globalThis as { asked?: string[] }).asked = asked;
  try {
    await reminderFires('sent-next-turn', 'app', async (owner, state) => {
      expect(await appChat(owner, 'sent-next-turn')).toEqual([REMINDER_TEXT]);
      asked.length = 0;
      const headers = { 'x-waldo-do-name': 'sent-next-turn', 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' };
      const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers, body: JSON.stringify({ client_message_id: 'client-turn-0001', text: 'Anything from you today?' }) }));
      expect(sent.status).toBe(202);
      const { message_id: id } = await sent.json() as { message_id: string };
      await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
      const turn = asked.find(request => request.includes('Anything from you today?'));
      expect(turn).toContain('message to the app: delivered');
    });
  } finally { delete (globalThis as { asked?: string[] }).asked; }
});

it('a Telegram-only owner\'s reminder pushes nothing and never asks for push devices', async () => {
  await reminderFires('push-message-telegram', 'telegram', async (_owner, state) => {
    // The reminder ran: it is on its way to Telegram, in the delivery outbox or already sent.
    const queued = (state.storage.kv.get<FinalRecord[]>(FINAL_OUTBOX_KEY) ?? []).map(record => record.payload);
    expect([...wire.telegramSent, ...queued].map(({ chat_id, text }) => ({ chat_id, text }))).toEqual([{ chat_id: 7, text: REMINDER_TEXT }]);
    expect(wire.targetsAsked).toBe(0);
    expect(wire.pushes).toEqual([]);
    expect(pushLog(state)).toEqual([]);
  });
});

it('when Expo cannot be reached, the message is still in the app chat, and the failure is one fixed code', async () => {
  wire.expo = 'fails';
  await reminderFires('push-message-down', 'app', async (owner, state) => {
    expect(await appChat(owner, 'push-message-down')).toEqual([REMINDER_TEXT]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(visible()).toHaveLength(1);
    expect(pushLog(state).at(-1)).toEqual({ ok: 0, note: expect.stringMatching(/^send_failed\b/) });
    expect(JSON.stringify(state.storage.sql.exec("SELECT * FROM trace_log WHERE hop = 'app_push'").toArray())).not.toContain(EXPO_TOKEN);
  });
});

it('without Expo\'s access token the message still reaches the app chat, and push reads no devices', async () => {
  await reminderFires('push-message-unconfigured', 'app', async (owner, state) => {
    expect(await appChat(owner, 'push-message-unconfigured')).toEqual([REMINDER_TEXT]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect([wire.targetsAsked, wire.pushes.length]).toEqual([0, 0]);
    expect(pushLog(state)).toEqual([{ ok: 0, note: expect.stringMatching(/^not_configured\b/) }]);
  }, false);
});

it('a device Expo no longer reaches is retired in the directory, signed for this owner on the epoch that was read', async () => {
  wire.expo = 'unregistered';
  await reminderFires('push-message-retire', 'app', async (owner, state) => {
    expect(await appChat(owner, 'push-message-retire')).toEqual([REMINDER_TEXT]);
    await new Promise(resolve => setTimeout(resolve, 0));
    // The silent sync nudge and the visible line each find the device gone and each retire it, with the same signed call.
    const retire = { p_do_name: 'push-message-retire', p_installation_id: INSTALLATION, p_device_epoch: 4, p_at: expect.any(Number), p_sig: expect.any(String) };
    expect(wire.retired).toEqual([retire, retire]);
    const { p_at: at, p_sig: signature } = wire.retired[0] as { p_at: number; p_sig: string };
    expect(signature).toBe(await routerSignature(directory.WALDO_ROUTER_HMAC_SECRET, at, `app.push.retire.push-message-retire.${INSTALLATION}.4`));
    expect(pushLog(state).map(row => row.note?.split(':')[0])).toEqual(['partial', 'retired']);
  });
});
