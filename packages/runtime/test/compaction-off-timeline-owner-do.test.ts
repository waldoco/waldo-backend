// A chat off the one timeline (an owner who writes only on WhatsApp, with no app) compacts like the app's chain: its long
// history becomes a summary plus a verbatim tail, the span is offered to memory first, and the next turn reads the summary.
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import type { ConversationEntry } from '@waldo/contracts';
import { OwnerDO } from '../src/channels/owner-do';
import { handleWhatsAppWebhook } from '../src/channels/whatsapp-webhook';
import type { OwnerDirectory } from '../src/identity/owner-directory';
import { COMPACTION_INSTRUCTION } from '../src/conversation/compaction';
import { FLUSH_INSTRUCTION } from '../src/memory/claims';
import { MEMORY_FILES_FLUSH } from '../src/prompt/messaging-behavior';
import { drainWhatsAppTurns } from './helpers/whatsapp-drain';

type Body = { instructions?: string; input?: readonly unknown[]; text?: { format?: { name?: string } } };
const SUMMARY = 'Owner instructions:\n- The caterer needs the final count by Thursday.';
// during: work run while the summary call is in flight, given the call's abort signal.
const { calls, hooks } = vi.hoisted(() => ({ calls: [] as Body[], hooks: { during: async (_signal?: AbortSignal): Promise<void> => undefined } }));
vi.mock('openai', () => ({ default: class {
  responses = { create: async (body: Body, options?: { signal?: AbortSignal }) => {
    calls.push(structuredClone(body));
    const { COMPACTION_INSTRUCTION: instruction } = await import('../src/conversation/compaction');
    if (body.instructions === instruction) await hooks.during(options?.signal);
    const text = body.instructions === instruction ? (JSON.stringify(body.input).includes('Telegram note') ? 'Owner instructions:\n- Keep the harbour walk at noon.' : 'Owner instructions:\n- The caterer needs the final count by Thursday.')
      : body.text?.format ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}'
      : `Reply ${calls.length}.`;
    return { id: `fixture-${calls.length}`, output_text: text, output: [], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
  } };
} }));

const SUBJECT = '15550004444';
const APP_SECRET = 'fictional-app-secret';
const sign = async (body: string): Promise<string> => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `sha256=${[...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('')}`;
};
const deliver = async (instance: OwnerDO, id: string, text: string, doName: string) => {
  await post(instance, id, text, doName);
  await drainWhatsAppTurns(instance);
};
// The webhook's ack only: the message is admitted and waits for a drain.
const post = async (instance: OwnerDO, id: string, text: string, doName: string) => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'fictional-waba', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: 'fictional-phone-id' },
    contacts: [{ profile: { name: 'Fictional Owner' }, wa_id: SUBJECT }], messages: [{ from: SUBJECT, id, timestamp: '1700000000', text: { body: text }, type: 'text' }],
  } }] }] });
  const owners = { idFromName: (name: string) => name, get: () => ({ fetch: (url: string, init?: RequestInit) => instance.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
  const directory: OwnerDirectory = { byPresence: async () => ({ doName, subject: SUBJECT, timezone: null }), redeem: async () => null };
  const request = new Request('https://w.test/whatsapp/webhook', { method: 'POST', body, headers: { 'x-hub-signature-256': await sign(body) } });
  expect((await handleWhatsAppWebhook(request, { OWNER_DO: owners, WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' }, () => undefined, directory)).status).toBe(200);
};

const isSummary = (body: Body) => body.instructions === COMPACTION_INSTRUCTION;

it('a long WhatsApp chat off the timeline compacts after its turn: memory first, then a summary the next turn reads', async () => {
  const doName = 'compaction-off-timeline';
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ messages: [{ id: 'wamid.out' }] }));
    const instance = new OwnerDO(state, { ...env, WALDO_COMPACTION: 'on', WALDO_ONE_TIMELINE: '0', WALDO_HISTORY_BUDGET_TOKENS: '11429',
      OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    try {
      const said = Array.from({ length: 14 }, (_, index) => `Note ${index}: ${'the venue changed again and the caterer needs the final count by Thursday. '.repeat(51).trim()}`);
      for (const [index, text] of said.entries()) await deliver(instance, `wamid.offline.${index}`, text, doName);
      const summaryAt = calls.findIndex(isSummary);
      expect(summaryAt, 'a summary call ran').toBeGreaterThan(0);
      expect(calls.filter(isSummary)).toHaveLength(1);
      // The span is offered to memory, the claims then the memory files, right before the summary takes its place.
      const flushes = calls.slice(summaryAt - 2, summaryAt);
      expect(flushes.map((body) => body.instructions)).toEqual([FLUSH_INSTRUCTION, MEMORY_FILES_FLUSH]);
      for (const flush of flushes) expect(JSON.stringify(flush.input)).toContain('Note 0: ');
      const rows = [...(await state.storage.list<ConversationEntry>({ prefix: 'conv:' })).values()];
      const summary = rows.find((row) => row.role === 'compaction');
      expect(summary?.modelPayload).toBe(SUMMARY);
      expect(summary?.chatId).toBe(rows.find((row) => row.role === 'user')?.chatId);
      // Every reply after it reads the summary, and the rows it covers are gone from the model's view.
      const later = calls.slice(summaryAt + 1).filter((body) => !isSummary(body) && !body.text?.format);
      expect(later.length).toBeGreaterThan(0);
      for (const body of later) {
        expect(JSON.stringify(body.input)).toContain('The caterer needs the final count by Thursday.');
        expect(JSON.stringify(body.input)).not.toContain('Note 0: ');
      }
      expect(JSON.stringify(later.at(-1)!.input)).toContain(said.at(-1)!.slice(0, 200));
    } finally { net.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);

it('with compaction off, the same chat writes no summary', async () => {
  const doName = 'compaction-off-timeline-off';
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ messages: [{ id: 'wamid.out' }] }));
    const instance = new OwnerDO(state, { ...env, WALDO_COMPACTION: 'off', WALDO_ONE_TIMELINE: '0', WALDO_HISTORY_BUDGET_TOKENS: '11429',
      OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    try {
      for (let index = 0; index < 14; index++) await deliver(instance, `wamid.offline-off.${index}`, `Note ${index}: ${'the venue changed again. '.repeat(160)}`, doName);
      expect(calls.some(isSummary)).toBe(false);
      expect([...(await state.storage.list<ConversationEntry>({ prefix: 'conv:' })).values()].some((row) => row.role === 'compaction')).toBe(false);
    } finally { net.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);

it('an owner message on the chat while its summary is being written stops it: nothing is written, and the message gets its turn', async () => {
  const doName = 'compaction-off-timeline-mid';
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ messages: [{ id: 'wamid.out' }] }));
    const instance = new OwnerDO(state, { ...env, WALDO_COMPACTION: 'on', WALDO_ONE_TIMELINE: '0', WALDO_HISTORY_BUDGET_TOKENS: '11429',
      OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    let stopped = false;
    hooks.during = async (signal) => {
      hooks.during = async () => undefined;
      await post(instance, 'wamid.offline-mid.new', 'One more thing: the venue is Lotus Hall.', doName);
      await vi.waitFor(() => { expect(signal?.aborted).toBe(true); }, { timeout: 5_000, interval: 10 });
      stopped = true;
      throw new DOMException('aborted', 'AbortError');
    };
    try {
      for (let index = 0; index < 14 && !stopped; index++) await deliver(instance, `wamid.offline-mid.${index}`, `Note ${index}: ${'the venue changed again and the caterer needs the final count by Thursday. '.repeat(51).trim()}`, doName);
      expect(stopped).toBe(true);
      expect([...(await state.storage.list<ConversationEntry>({ prefix: 'conv:' })).values()].some((row) => row.role === 'compaction')).toBe(false);
      await drainWhatsAppTurns(instance);
      const replies = calls.filter((body) => !isSummary(body) && !body.text?.format);
      expect(JSON.stringify(replies.at(-1)!.input)).toContain('the venue is Lotus Hall');
    } finally { hooks.during = async () => undefined; net.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);

const NOTE = 'the venue changed again and the caterer needs the final count by Thursday. '.repeat(51).trim();
const sent = (url: string) => url.includes('api.telegram.org')
  ? Response.json({ ok: true, result: { message_id: 1, chat: { id: 81101 }, date: 1 } }) : Response.json({ messages: [{ id: 'wamid.out' }] });

it('with the wake switch on, as in staging, the chat is compacted in a later alarm pass of its own', async () => {
  const doName = 'compaction-off-timeline-wake';
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => sent(String(input instanceof Request ? input.url : input)));
    // The wake a drain arms is a real alarm, and the runtime serves it on its own OwnerDO over this storage, with the test
    // config's compaction off: that pass would take the ask and write no summary. The passes this test runs are the wakes.
    const armed = vi.spyOn(state.storage, 'setAlarm').mockResolvedValue(undefined);
    const instance = new OwnerDO(state, { ...env, WALDO_COMPACTION: 'on', WALDO_COMPACTION_WAKE: '1', WALDO_ONE_TIMELINE: '0', WALDO_HISTORY_BUDGET_TOKENS: '11429',
      OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    try {
      for (let index = 0; index < 12; index++) await deliver(instance, `wamid.offline-wake.${index}`, `Note ${index}: ${NOTE}`, doName);
      // The drains that made the chain due only asked; the summary waits for a pass of its own.
      expect(calls.some(isSummary)).toBe(false);
      // Past the wake's delay, as a loaded machine's slow drains are: nothing but these passes takes the ask.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      // A pass with no room left for the summary's budget (counted on the real clock) defers it to the next, as a later alarm
      // would in production; a loaded machine can need several.
      for (let pass = 0; pass < 8 && !calls.some(isSummary); pass++) await instance.alarm();
      expect(calls.filter(isSummary)).toHaveLength(1);
      const summary = [...(await state.storage.list<ConversationEntry>({ prefix: 'conv:' })).values()].find((row) => row.role === 'compaction');
      expect(summary?.modelPayload).toBe(SUMMARY);
    } finally { net.mockRestore(); armed.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);

it('WhatsApp and Telegram keep their own chains in one store: each compacts only its own rows and reads only its own summary', async () => {
  const doName = 'compaction-off-timeline-two-chats';
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => sent(String(input instanceof Request ? input.url : input)));
    const instance = new OwnerDO(state, { ...env, WALDO_COMPACTION: 'on', WALDO_ONE_TIMELINE: '0', WALDO_HISTORY_BUDGET_TOKENS: '11429',
      TELEGRAM_BOT_TOKEN: '12345:fictional', TELEGRAM_WEBHOOK_SECRET: 'fictional-inbox-secret',
      OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    const telegram = async (id: number, text: string) => {
      const response = await instance.fetch(new Request('https://local.invalid/enqueue', { method: 'POST',
        headers: { 'x-waldo-inbox-secret': 'fictional-inbox-secret', 'x-waldo-telegram-subject': '81101', 'x-waldo-do-name': doName },
        body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: 81101, is_bot: false }, chat: { id: 81101, type: 'private' }, text } }) }));
      expect(response.status).toBe(200);
      // The inbox lane of an alarm pass, run here directly: a pass runs one lane at a time.
      const owner = instance as unknown as { serial(work: () => Promise<void>): Promise<void>; drainInbox(): Promise<void> };
      await owner.serial(() => owner.drainInbox());
    };
    try {
      await telegram(1, 'Telegram says: the harbour walk is at noon.');
      // Telegram's own chain compacts too, before WhatsApp's.
      for (let index = 0; index < 12; index++) await telegram(10 + index, `Telegram note ${index}: ${NOTE}`);
      const telegramSummary = calls.findIndex(isSummary);
      expect(telegramSummary).toBeGreaterThan(0);
      expect(JSON.stringify(calls[telegramSummary]!.input)).toContain('Telegram note 0: ');
      calls.length = 0;
      for (let index = 0; index < 14; index++) await deliver(instance, `wamid.two-chats.${index}`, `Note ${index}: ${NOTE}`, doName);
      const summaryAt = calls.findIndex(isSummary);
      expect(summaryAt).toBeGreaterThan(0);
      expect(JSON.stringify(calls[summaryAt]!.input)).not.toContain('harbour walk');
      const rows = [...(await state.storage.list<ConversationEntry>({ prefix: 'conv:' })).values()];
      const summaries = rows.filter((row) => row.role === 'compaction');
      const chatOf = (start: string) => rows.find((row) => row.role === 'user' && row.modelPayload.startsWith(start))!.chatId;
      expect(summaries.map((row) => row.chatId).sort()).toEqual([chatOf('Note 0'), chatOf('Telegram note 0')].sort());
      expect(chatOf('Note 0')).not.toBe(chatOf('Telegram note 0'));
      const before = calls.length;
      await telegram(2, 'Telegram again: is the walk still on?');
      const telegramReply = calls.slice(before).filter((body) => !isSummary(body) && !body.text?.format).at(-1)!;
      expect(JSON.stringify(telegramReply.input)).toContain('Keep the harbour walk at noon.');
      expect(JSON.stringify(telegramReply.input)).not.toContain('The caterer needs the final count by Thursday.');
      expect(JSON.stringify(telegramReply.input)).not.toContain('Note 0: ');
      await deliver(instance, 'wamid.two-chats.last', 'And the cake?', doName);
      const whatsappReply = calls.filter((body) => !isSummary(body) && !body.text?.format).at(-1)!;
      expect(JSON.stringify(whatsappReply.input)).toContain('The caterer needs the final count by Thursday.');
      expect(JSON.stringify(whatsappReply.input)).not.toContain('harbour walk');
      expect(JSON.stringify(whatsappReply.input)).not.toContain('Telegram note');
    } finally { net.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);
