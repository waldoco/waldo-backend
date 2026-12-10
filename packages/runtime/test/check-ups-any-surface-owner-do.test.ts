import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { traceBook } from '../src/channels/harness';
import { checkUpBook } from '../src/channels/check-ups';
import { claimStore } from '../src/memory/claims';
import { inboxStore } from '../src/inbox/store';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// Check-ups through the real owner object. Every calendar event that ends wakes a run, whatever the owner's check-up setting and
// whichever surface reaches them: with check-ups off the run still verifies and records what it found, and only asking the
// owner is off; with no app, the question goes to the surface that does reach them, as text. The model is scripted.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], loopPrompts: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    const reply = (text: string, call?: Call) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    if (sent.includes('This run:')) model.loopPrompts.push(sent);
    // The script advances only on a loop run's call that offers its next tool.
    const next = sent.includes('This run:') && model.script[0] && request.request.tools?.some(tool => tool.name === model.script[0]!.name) ? model.script.shift() : undefined;
    return next ? reply('', next) : reply('Done.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '5b1e7d29-6c4a-4f83-9e20-1d8a3c6f4b57';
const SUBJECT = '15550007777';
const QUESTION = 'Did the morning run happen?';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const whatsapp = { WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id', WHATSAPP_REENGAGE_TEMPLATE: 'waldo_update_ready', WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE: 'en' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T09:00:00Z`);
const ENDS = new Date(NOW - 31 * 60_000).toISOString();
const end = (args: Record<string, unknown>): Call => ({ name: 'end_run', arguments: JSON.stringify(args) });
// record_check_up is reached through the tool loader, as a run reaches any tool beyond its core list.
const record: Call = { name: 'use_tool', arguments: JSON.stringify({ name: 'record_check_up', arguments: { event_id: 'run1', title: 'Morning run', category: 'activity', outcome: 'asked', basis: 'unknown', sources: ['watch'], summary: 'No workout on the watch.' } }) };
const ask = end({ outcome: 'ask_owner', reason: 'no workout on the watch', message: QUESTION, replies: ['Done', 'Partly', 'Skipped'] });
const wire = vi.hoisted(() => ({ texts: [] as string[] }));

beforeEach(() => {
  model.script = []; model.loopPrompts = []; wire.texts = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (url === 'https://graph.facebook.com/v26.0/fictional-phone-id/messages') {
      const body = JSON.parse(String(init?.body)) as { to: string; type: string; text?: { body: string } };
      if (body.type === 'text') wire.texts.push(body.text!.body);
      return Response.json({ messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: body.to }], messages: [{ id: `wamid.out.${wire.texts.length}` }] });
    }
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// A calendar event that ended half an hour ago, for an owner reached on WhatsApp alone; the alarm passes run its check-up and
// drain the outbox. Returns how the run settled, what it recorded, and what reached WhatsApp.
const checkUp = (name: string, script: readonly Call[], settings?: (book: ReturnType<typeof checkUpBook>) => void) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  model.script = [...script];
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  const kv = state.storage.kv;
  kv.put('do_name', name); kv.put('whatsapp_subject', SUBJECT); kv.put('wa_last_inbound_ms', NOW - 60 * 60_000);
  kv.put('timezone', 'UTC'); kv.put('timezone_confirmed', true);
  await state.storage.put('origin', 'https://fixture.invalid');
  const book = checkUpBook(state.storage.sql, Date.now);
  settings?.(book);
  inboxStore(state.storage.sql).append({ dedupe_key: 'cal-run', occurred_at: NOW - 91 * 60_000,
    body: { kind: 'calendar', account: 'owner@example.com', calendar_id: 'primary', event_id: 'run1', change: 'created', title: 'Morning run', starts_at: new Date(NOW - 91 * 60_000).toISOString(), ends_at: ENDS } });
  const owner = new OwnerDO(state, { ...env, ...directory, ...whatsapp, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, UNDOABLE_INWARD: '1' } as never);
  try {
    // Each pass is a minute on: the outbox sends a record a moment after it is queued.
    for (let pass = 0; pass < 4; pass++) { await state.storage.deleteAlarm(); await owner.alarm(); vi.setSystemTime(Date.now() + 60_000); }
    return {
      outcomes: state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.note),
      recorded: book.today('UTC', Date.now()).map(row => row.summary),
      prompt: model.loopPrompts[0] ?? '',
      left: model.script.length,
    };
  } finally { await state.storage.deleteAlarm(); }
});

describe('a check-up reaches the owner wherever they are, and runs whatever their setting', { timeout: 30_000 }, () => {
  it('with check-ups off, the run still happens and records what it found, and nothing is sent', async () => {
    const result = await checkUp('check-up-off', [record, ask], book => book.set({ on: false }));
    expect(result.left).toBe(0);
    expect(result.prompt).toContain('Check-up due: \\"Morning run\\"');
    expect(result.prompt).toContain('Check-ups are off: a check-up run still verifies and records what it finds');
    expect(result.recorded).toEqual(['No workout on the watch.']);
    expect(result.outcomes).toEqual(['held_consent']);
    expect(wire.texts).toEqual([]);
  });

  it('with no app bound and WhatsApp reaching the owner, the question arrives on WhatsApp as text', async () => {
    const result = await checkUp('check-up-whatsapp', [record, ask]);
    expect(result.left).toBe(0);
    expect(result.outcomes).toEqual(['speak']);
    expect(wire.texts.some(text => text.startsWith(QUESTION))).toBe(true);
  });
});
