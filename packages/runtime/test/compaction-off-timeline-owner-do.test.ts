// A chat off the one timeline (an owner who writes only on WhatsApp, with no app) compacts like the app's chain: its long
// history becomes a summary plus a verbatim tail, the span is offered to memory first, and the next turn reads the summary.
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import type { ConversationEntry } from '@waldo/contracts';
import { OwnerDO } from '../src/channels/owner-do';
import { handleWhatsAppWebhook } from '../src/channels/whatsapp-webhook';
import type { OwnerDirectory } from '../src/identity/owner-directory';
import { COMPACTION_INSTRUCTION } from '../src/conversation/compaction';
import { drainWhatsAppTurns } from './helpers/whatsapp-drain';

type Body = { instructions?: string; input?: readonly unknown[]; text?: { format?: { name?: string } } };
const SUMMARY = 'Owner instructions:\n- The caterer needs the final count by Thursday.';
const { calls } = vi.hoisted(() => ({ calls: [] as Body[] }));
vi.mock('openai', () => ({ default: class {
  responses = { create: async (body: Body) => {
    calls.push(structuredClone(body));
    const { COMPACTION_INSTRUCTION: instruction } = await import('../src/conversation/compaction');
    const text = body.instructions === instruction ? 'Owner instructions:\n- The caterer needs the final count by Thursday.'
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
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'fictional-waba', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: 'fictional-phone-id' },
    contacts: [{ profile: { name: 'Fictional Owner' }, wa_id: SUBJECT }], messages: [{ from: SUBJECT, id, timestamp: '1700000000', text: { body: text }, type: 'text' }],
  } }] }] });
  const owners = { idFromName: (name: string) => name, get: () => ({ fetch: (url: string, init?: RequestInit) => instance.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
  const directory: OwnerDirectory = { byPresence: async () => ({ doName, subject: SUBJECT, timezone: null }), redeem: async () => null };
  const request = new Request('https://w.test/whatsapp/webhook', { method: 'POST', body, headers: { 'x-hub-signature-256': await sign(body) } });
  expect((await handleWhatsAppWebhook(request, { OWNER_DO: owners, WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' }, () => undefined, directory)).status).toBe(200);
  await drainWhatsAppTurns(instance);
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
      // The span is offered to memory before the summary takes its place.
      expect(calls.slice(0, summaryAt).some((body) => body.text?.format?.name === 'claim_ops')).toBe(true);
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
