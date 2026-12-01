// A chat call has a ceiling on its whole input (40k tokens, 80k hard). The history is the layer that grows without bound,
// so the switch holds it to the conversation layer's budget; the rest of the call is measured against the ceiling.
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { OwnerDO } from '../src/channels/owner-do';
import { handleWhatsAppWebhook } from '../src/channels/whatsapp-webhook';
import type { OwnerDirectory } from '../src/identity/owner-directory';
import { drainWhatsAppTurns } from './helpers/whatsapp-drain';
import { CONTEXT_BUDGET } from '../src/conversation/context-budget';
import { usableContextTokens, WALDO_CHAT_MODEL } from '@waldo/contracts';

type Body = { instructions?: string; tools?: unknown; input?: readonly unknown[]; prompt_cache_key?: string };
const { calls } = vi.hoisted(() => ({ calls: [] as Body[] }));
vi.mock('openai', () => ({ default: class {
  responses = { create: async (body: Body) => {
    calls.push(structuredClone(body));
    return { id: `fixture-${calls.length}`, output_text: `Reply ${calls.length}.`, output: [], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
  } };
} }));

const SUBJECT = '15550003333';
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
// A WhatsApp chat's history is held to the conversation layer's budget whether or not WALDO_CALL_CEILINGS is on; with it on,
// every reply call reports the model's ceiling and whether the whole call went over it. The budget is set small here so a
// short chat outgrows it.
const HISTORY = 20_000;
type ReplyShape = { history_tokens_est?: number; tools_tokens_est?: number; system_tokens_est?: number; current_tokens_est?: number; ceiling_tokens?: number; over_ceiling?: boolean };
// A successful hop prints nothing to the console, so the reply call's context shape is read from the trace export.
const CONTEXT_PREFIX = 'langfuse.observation.metadata.context_';
const exported: string[] = [];
const replyShapes = (): ReplyShape[] => exported.flatMap((body) => (JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: { attributes: { key: string; value: { stringValue: string } }[] }[] }[] }[] })
  .resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)).flatMap(({ attributes }) => {
    const at = new Map(attributes.map(({ key, value }) => [key, value.stringValue]));
    if (at.get('langfuse.observation.metadata.hop') !== 'llm_reply') return [];
    return [Object.fromEntries([...at].flatMap(([key, text]) => key.startsWith(CONTEXT_PREFIX) ? [[key.slice(CONTEXT_PREFIX.length), text === 'true' || text === 'false' ? text === 'true' : Number(text)]] : []))] as ReplyShape[];
  }));

it.each([['1'], [undefined]] as const)('a long WhatsApp chat with WALDO_CALL_CEILINGS=%s', async (ceilings) => {
  const doName = `call-ceilings-${ceilings ?? 'off'}`;
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    exported.length = 0;
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input instanceof Request ? input.url : input).startsWith('https://langfuse.test')) { exported.push(String(init?.body)); return Response.json({}); }
      return Response.json({ messages: [{ id: 'wamid.out' }] });
    });
    const instance = new OwnerDO(state, { ...env, LANGFUSE_PUBLIC_KEY: 'pk-lf-synthetic', LANGFUSE_SECRET_KEY: 'sk-lf-synthetic', LANGFUSE_BASE_URL: 'https://langfuse.test', ...(ceilings ? { WALDO_CALL_CEILINGS: ceilings } : {}), WALDO_HISTORY_BUDGET_TOKENS: String(HISTORY), OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    try {
      const said = Array.from({ length: 36 }, (_, index) => `Note ${index}: ${'the venue changed again and the caterer needs the final count by Thursday. '.repeat(51)}`);
      for (const [index, text] of said.entries()) await deliver(instance, `wamid.ceiling.${index}`, text, doName);
      const shapes = replyShapes();
      expect(shapes).toHaveLength(said.length);
      const last = shapes.at(-1)!;
      // The newest message always goes whole: what gives way is the oldest history.
      expect(JSON.stringify(calls.at(-1)!.input!.at(-1))).toContain(said.at(-1)!.slice(0, 200));
      for (const shape of shapes) expect(shape.history_tokens_est!).toBeLessThanOrEqual(HISTORY * 1.1);
      expect(last.history_tokens_est!).toBeGreaterThan(HISTORY * 0.6);
      if (ceilings) {
        for (const shape of shapes) {
          expect(shape.ceiling_tokens).toBe(CONTEXT_BUDGET.chatCeilingTokens);
          const whole = shape.tools_tokens_est! + shape.system_tokens_est! + shape.history_tokens_est! + shape.current_tokens_est!;
          expect(shape.over_ceiling).toBe(whole > CONTEXT_BUDGET.chatCeilingTokens);
        }
      } else {
        expect(shapes.every((shape) => shape.ceiling_tokens === undefined && shape.over_ceiling === undefined)).toBe(true);
      }
    } finally { net.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);

// The budget's sizes are deploy settings. With the stepped window on as well, each cut keeps the latest exchanges whole:
// what gives way is always the oldest history, never part of a recent message.
it('the history budget comes from its setting and the chat ceiling from the model, and a stepped cut keeps the latest exchanges whole', async () => {
  const doName = 'call-ceilings-settings-stepped';
  calls.length = 0;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_instance, state) => {
    exported.length = 0;
    const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input instanceof Request ? input.url : input).startsWith('https://langfuse.test')) { exported.push(String(init?.body)); return Response.json({}); }
      return Response.json({ messages: [{ id: 'wamid.out' }] });
    });
    const instance = new OwnerDO(state, { ...env, LANGFUSE_PUBLIC_KEY: 'pk-lf-synthetic', LANGFUSE_SECRET_KEY: 'sk-lf-synthetic', LANGFUSE_BASE_URL: 'https://langfuse.test', WALDO_CALL_CEILINGS: '1', WALDO_STEPPED_WINDOW: '1', WALDO_HISTORY_BUDGET_TOKENS: '11429',
      OPENAI_API_KEY: 'fictional-model-key', WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id' });
    try {
      const said = Array.from({ length: 12 }, (_, index) => `Note ${index}: ${'the venue changed again and the caterer needs the final count by Thursday. '.repeat(51).trim()}`);
      for (const [index, text] of said.entries()) await deliver(instance, `wamid.stepped.${index}`, text, doName);
      const shapes = replyShapes();
      expect(shapes).toHaveLength(said.length);
      for (const shape of shapes) {
        expect(shape.history_tokens_est!).toBeLessThanOrEqual(11_429 * 1.1);
        expect(shape.ceiling_tokens).toBe(usableContextTokens(WALDO_CHAT_MODEL));
      }
      expect(shapes.at(-1)!.history_tokens_est!).toBeGreaterThan(11_429 * 0.3);
      const replies = calls.filter((body) => JSON.stringify(body.input).includes('Note '));
      expect(replies).toHaveLength(said.length);
      for (const [index, body] of replies.entries()) {
        const sent = JSON.stringify(body.input);
        for (const earlier of said.slice(Math.max(0, index - 3), index)) expect(sent.includes(JSON.stringify(earlier).slice(1, -1)), `${index}: ${earlier.slice(0, 8)} in ${sent.length} chars`).toBe(true);
      }
      // Some early note has given way by the end, and none is cut part way through.
      expect(JSON.stringify(replies.at(-1)!.input)).not.toContain('Note 0: ');
      const kept = said.filter((text) => JSON.stringify(replies.at(-1)!.input).includes(text.slice(0, 12)));
      for (const text of kept) expect(JSON.stringify(replies.at(-1)!.input)).toContain(JSON.stringify(text).slice(1, -1));
    } finally { net.mockRestore(); await state.storage.deleteAlarm(); }
  });
}, 240_000);
