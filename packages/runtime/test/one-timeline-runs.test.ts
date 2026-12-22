// One timeline for the runs Waldo starts: a run reads the owner's own chain (what they said on WhatsApp, what Waldo answered
// and what earlier runs delivered), as the same message blocks the owner's chat turn sent. Each delivered message is one row on
// that chain, written by its delivery; a run's prompt and draft are not on it. Real owner object and loop; the model is
// scripted and each call is rendered on Anthropic's wire.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import { PROACTIVE_SURFACE_KEY } from '../src/channels/proactive-surface';
import { traceBook } from '../src/channels/harness';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { inboxStore } from '../src/inbox/store';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { drainWhatsAppTurns } from './helpers/whatsapp-drain';
import { nothingToSend, sends } from './helpers/run-end';

const RUN_MARK = 'This run:';
const FIRST = 'The board deck moved to Thursday.';
const SECOND = 'And the dentist is Friday at 9.';
const THIRD = 'Move the gym to 7 tomorrow.';
const ANSWER = (said: string) => `Got it: ${said.slice(0, 20)}`;
const REPORT = 'The deck review notes: Sam wants the pricing slide first.';
const DELIVERED = 'Your deck review with Sam is at 3 on Thursday; the slides are in the shared folder.';
const model = vi.hoisted(() => ({ calls: [] as LLMGatewayRequest[], speak: '' }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(call: LLMGatewayRequest) {
    const { request } = call;
    const reply = (text: string, tool_calls?: { call_id: string; name: string; arguments: string }[]) => ({ ok: true as const,
      data: { model: request.model, text, ...(tool_calls ? { tool_calls } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.response_format) return reply(request.response_format.name === 'claim_ops' ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : '{}');
    const { OWNER_NOTE_PASS } = await import('../src/memory/owner-note');
    if (JSON.stringify(request.system ?? '').includes(JSON.stringify(OWNER_NOTE_PASS).slice(1, 60))) return reply('');
    model.calls.push(call);
    const last = String(request.messages.at(-1)?.content ?? '');
    if (last.includes(RUN_MARK)) return request.tool_turns?.length ? reply('') : reply('', [{ call_id: `end-${model.calls.length}`, name: 'end_run', arguments: JSON.stringify(model.speak ? sends(model.speak) : nothingToSend()) }]);
    return reply(ANSWER([THIRD, SECOND, FIRST].find(said => last.includes(said)) ?? FIRST));
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');
type Owner = InstanceType<typeof OwnerDO>;

const OWNER_ID = '5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a';
const PRINCIPAL = `prn_${OWNER_ID.replaceAll('-', '')}`;
const SUBJECT = '15550007777';
const NOW = Date.parse('2031-04-09T09:00:00Z');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const whatsapp = { WHATSAPP_ACCESS_TOKEN: 'fictional-whatsapp-token', WHATSAPP_PHONE_NUMBER_ID: 'fictional-phone-id', WHATSAPP_REENGAGE_TEMPLATE: 'waldo_update_ready', WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE: 'en' };
// The deployed staging worker's switches that shape what a run reads and how it is cached (wrangler.jsonc env.staging).
const STAGING = { WALDO_MODEL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'synthetic-fixture', WALDO_JOB_OUTCOME_ROWS: '1', MEMORY_FILES: '1', UNDOABLE_INWARD: '1', WALDO_STRONG_ROLES: '1', WALDO_TOOL_LOADER: 'harness',
  WALDO_ONE_TIMELINE: '1', PROACTIVE_BOTH_DEFAULT: '1', WAKE_MODEL_LOOK: 'plans', WALDO_COMPACTION: 'on', WALDO_HISTORY_BUDGET_TOKENS: '120000' };
const wire = vi.hoisted(() => ({ whatsappTexts: [] as string[] }));

beforeEach(() => {
  model.calls = []; model.speak = ''; wire.whatsappTexts = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'health_log_recent') return Response.json([]);
    if (fn === 'route_agent_mail') return Response.json([]);
    if (url === 'https://graph.facebook.com/v26.0/fictional-phone-id/messages') {
      const body = JSON.parse(String(init?.body)) as { to: string; type: string; text?: { body: string } };
      if (body.type === 'text') wire.whatsappTexts.push(body.text!.body);
      return Response.json({ messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: SUBJECT }], messages: [{ id: `wamid.out.${wire.whatsappTexts.length}` }] });
    }
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// The exact body the Anthropic adapter would send for one gateway request, on the cached route the owner's turns and runs take.
const wireBody = async (call: LLMGatewayRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const client = { messages: { create: async (sent: Record<string, unknown>) => { body = sent; return { id: 'msg_1', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never;
  const step = { provider: ANTHROPIC_PROVIDER, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, cache: 'anthropic_native' as const };
  const { reasoning_effort: _effort, web_search: _search, ...rest } = call.request;
  await new AnthropicMessagesAdapter({ apiKey: 'test-key', client }).complete({ request: { ...rest, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};
// Every block a body sends, in cache order and without its markers: tools, system, then each message's content blocks.
const blocks = (body: Record<string, unknown>): string[] => {
  const system = body.system as string | unknown[];
  return [...(body.tools as unknown[] ?? []), ...(typeof system === 'string' ? [{ type: 'text', text: system }] : system),
    ...(body.messages as Array<{ role: string; content: string | unknown[] }>).flatMap(message => typeof message.content === 'string' ? [{ role: message.role, type: 'text', text: message.content }] : message.content.map(block => ({ role: message.role, ...(block as object) })))]
    .map(block => { const { cache_control: _mark, ...bare } = block as { cache_control?: unknown }; return JSON.stringify(bare); });
};
const shared = (a: readonly string[], b: readonly string[]) => { let at = 0; while (at < a.length && at < b.length && a[at] === b[at]) at += 1; return at; };

const withOwner = (name: string, run: (owner: Owner, state: DurableObjectState) => Promise<void>, shape: Readonly<{ app?: boolean; surface?: string; env?: Readonly<Record<string, string>> }> = {}) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (instance, state) => {
    const poolAlarm = vi.spyOn(instance as Owner, 'alarm').mockResolvedValue(undefined);
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name);
    if (shape.app !== false) state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    if (shape.surface) state.storage.kv.put(PROACTIVE_SURFACE_KEY, shape.surface);
    state.storage.kv.put('whatsapp_subject', SUBJECT);
    state.storage.kv.put('wa_last_inbound_ms', Date.now() - 60_000);
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    await state.storage.put('origin', 'https://fixture.invalid');
    const owner = new OwnerDO(state, { ...env, ...directory, ...whatsapp, ...STAGING, TELEGRAM_BOT_TOKEN: undefined, WALDO_OWNER_TELEGRAM_ID: undefined,
      OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', ...shape.env } as never);
    try { await run(owner, state); } finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); }
  });

let wamid = 0;
const saysOnWhatsApp = async (owner: Owner, text: string) => {
  const response = await owner.fetch(new Request('https://telegram-owner/whatsapp-admit', {
    method: 'POST', headers: { 'x-waldo-whatsapp-subject': SUBJECT },
    body: JSON.stringify({ messages: [{ from: SUBJECT, id: `wamid.in.${++wamid}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] }),
  }));
  expect(response.status).toBe(200);
  await drainWhatsAppTurns(owner);
};
const SESSION = 'c'.repeat(64);
const saysInApp = async (owner: Owner, state: DurableObjectState, name: string, text: string) => {
  const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': SESSION, 'content-type': 'application/json' },
    body: JSON.stringify({ client_message_id: `client-${crypto.randomUUID()}`, text }) }));
  expect(sent.status).toBe(202);
  const { message_id: id } = await sent.json() as { message_id: string };
  for (let tries = 0; tries < 500 && state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state !== 'completed'; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
  expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed');
};
// Passes of the owner's alarm until the job has run and anything it said has gone out.
const passes = async (owner: Owner, state: DurableObjectState, done: () => boolean) => {
  for (let pass = 0; pass < 6 && !done(); pass += 1) { vi.setSystemTime(Date.now() + 1_000); await state.storage.deleteAlarm(); await OwnerDO.prototype.alarm.call(owner); }
};
const canonicalRows = (state: DurableObjectState) => [...state.storage.kv.list<{ id: string; role?: string; surface: string; modelPayload: string; modelProjection?: { mode: string } }>({ prefix: 'canonical-owner-v1:' })]
  .map(([, row]) => row).filter(row => row && typeof row === 'object' && 'surface' in row && 'modelPayload' in row);
// The run's Told today section, from its own message.
const toldIn = (call: LLMGatewayRequest) => { const moment = String(call.request.messages.at(-1)?.content ?? ''); return moment.slice(moment.indexOf('Told today'), moment.indexOf('New since the last run')); };
const runCalls = () => model.calls.filter(call => String(call.request.messages.at(-1)?.content ?? '').includes(RUN_MARK));
const chatCalls = () => model.calls.filter(call => !String(call.request.messages.at(-1)?.content ?? '').includes(RUN_MARK));

describe('the runs Waldo starts read the owner\'s one timeline', { timeout: 60_000 }, () => {
  it('a fact-woken run sees the owner\'s last WhatsApp exchange and an earlier run\'s delivery, and shares the chat\'s cached prefix', async () => {
    await withOwner('one-timeline-runs', async (owner, state) => {
      const jobs = () => loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      await saysOnWhatsApp(owner, FIRST);
      vi.setSystemTime(NOW + 60_000);
      await saysOnWhatsApp(owner, SECOND);

      // An earlier run speaks: its message is delivered once, and is one row on the owner's chain.
      vi.setSystemTime(NOW + 5 * 60_000);
      model.speak = DELIVERED;
      await jobs().arm({ id: 'follow_up:one-timeline:1', kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Look in on the deck.', set_by: 'model' });
      await passes(owner, state, () => jobs().get('follow_up:one-timeline:1')?.status !== 'armed' && wire.whatsappTexts.includes(DELIVERED));
      expect(runCalls()).toHaveLength(1);
      expect(wire.whatsappTexts.filter(text => text === DELIVERED)).toHaveLength(1);
      const deliveredRows = canonicalRows(state).filter(row => row.modelPayload.includes(DELIVERED));
      expect(deliveredRows).toHaveLength(1);
      expect(deliveredRows[0]).toMatchObject({ role: 'assistant', modelProjection: { mode: 'include' } });
      // The run's own prompt and draft never join the owner's chain.
      expect(canonicalRows(state).some(row => row.modelPayload.includes(RUN_MARK))).toBe(false);

      // The owner writes in the app.
      vi.setSystemTime(NOW + 8 * 60_000);
      await saysInApp(owner, state, 'one-timeline-runs', THIRD);
      const chat = chatCalls().at(-1)!;
      expect(String(chat.request.messages.at(-1)?.content)).toContain(THIRD);

      // A fact wakes the next run.
      vi.setSystemTime(NOW + 10 * 60_000);
      model.speak = '';
      inboxStore(state.storage.sql, Date.now).append({ dedupe_key: 'weather:one-timeline', occurred_at: Date.now(), body: { kind: 'weather', place: 'Pune', summary: 'rain from noon', for_hour: '2031-04-09T12:00' } });
      const facts = await jobs().factsArrived(0, 'inbox');
      vi.setSystemTime(Math.max(Date.now(), facts.due_at ?? Date.now()) + 1_000);
      await passes(owner, state, () => jobs().get(facts.id)?.status !== 'armed');
      expect(runCalls()).toHaveLength(2);
      const run = runCalls()[1]!;
      const history = run.request.messages.slice(0, -1).map(message => message.content).join('\n');
      // The owner's WhatsApp exchange and the earlier run's delivery, as the owner's chain holds them.
      for (const seen of [FIRST, SECOND, ANSWER(FIRST), ANSWER(SECOND), DELIVERED, THIRD, ANSWER(THIRD)]) expect(history).toContain(seen);
      // The earlier run's instructions are its own: only this run's message carries a run's instructions.
      expect(history).not.toContain(RUN_MARK);
      expect(String(run.request.messages.at(-1)?.content)).toContain('rain from noon');
      // What the run reads as a row, its Told today leaves out: the app's message and WhatsApp's copy of it are one row.
      expect(toldIn(runCalls()[0]!)).not.toContain(DELIVERED);
      expect(toldIn(run)).not.toContain(DELIVERED);

      // On the wire the run's history is the chat turn's: every message block the chat turn sent before its own message.
      const [chatBody, runBody] = await Promise.all([wireBody(chat), wireBody(run)]);
      const messageBlocks = (body: Record<string, unknown>) => blocks({ ...body, tools: [], system: [] });
      const chatOwn = (chatBody.messages as Array<{ content: unknown[] }>).at(-1)!.content.length;
      expect(shared(messageBlocks(chatBody), messageBlocks(runBody))).toBe(messageBlocks(chatBody).length - chatOwn);
      expect(state.storage.kv.get<string>('owner_principal_ref') ?? PRINCIPAL).toBe(PRINCIPAL);
    });
  });

  it('a task\'s answer that reached the owner on WhatsApp alone joins their chain once, and the next run reads it', async () => {
    const name = 'one-timeline-answer';
    await withOwner(name, async (owner, state) => {
      const jobs = () => loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      await saysOnWhatsApp(owner, FIRST);
      // What a task's report to work asked for on WhatsApp is, as the tasks lane queues it: an answer for that chat alone.
      type Runtime = { ready: Promise<void>; owner: number; finalOutbox: { enqueue(record: object): Promise<void>; records(): Array<{ id: string; status: string; providerMessageIds?: (string | null)[] }> }; settleFinal(record: object): Promise<void> };
      const chat = (owner as unknown as { setup(kind: string): Runtime }).setup('whatsapp');
      await chat.ready;
      await chat.finalOutbox.enqueue({ id: 'task-report:deck', trace: 'task:deck', payload: { chat_id: chat.owner, text: REPORT }, ownerSubject: String(chat.owner), doName: name, answersOwner: true });
      vi.setSystemTime(NOW + 60_000);
      await passes(owner, state, () => wire.whatsappTexts.includes(REPORT));
      expect(wire.whatsappTexts.filter(text => text === REPORT)).toHaveLength(1);
      // Accepted is not delivered: nothing joins the chain until WhatsApp reports it arrived.
      expect(canonicalRows(state).some(row => row.modelPayload.includes(REPORT))).toBe(false);
      const sent = chat.finalOutbox.records().find(record => record.id === 'task-report:deck')!;
      const arrived = await owner.fetch(new Request('https://telegram-owner/whatsapp-status', { method: 'POST', headers: { 'x-waldo-whatsapp-subject': SUBJECT },
        body: JSON.stringify({ delivered: (sent.providerMessageIds ?? []).filter(Boolean).map(id => ({ id, at: Date.now() })) }) }));
      expect(arrived.status).toBe(200);
      await passes(owner, state, () => canonicalRows(state).some(row => row.modelPayload.includes(REPORT)));
      // Settling it again finds the row its delivery wrote.
      const delivered = chat.finalOutbox.records().find(record => record.id === 'task-report:deck')!;
      expect(delivered.status).toBe('delivered');
      await chat.settleFinal(delivered);
      const rows = canonicalRows(state).filter(row => row.modelPayload.includes(REPORT));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ role: 'assistant', surface: 'whatsapp', modelProjection: { mode: 'include' } });

      vi.setSystemTime(NOW + 10 * 60_000);
      inboxStore(state.storage.sql, Date.now).append({ dedupe_key: 'weather:one-timeline-answer', occurred_at: Date.now(), body: { kind: 'weather', place: 'Pune', summary: 'rain from noon', for_hour: '2031-04-09T12:00' } });
      const facts = await jobs().factsArrived(0, 'inbox');
      vi.setSystemTime(Math.max(Date.now(), facts.due_at ?? Date.now()) + 1_000);
      await passes(owner, state, () => jobs().get(facts.id)?.status !== 'armed');
      const history = runCalls().at(-1)!.request.messages.slice(0, -1).map(message => message.content).join('\n');
      for (const seen of [FIRST, ANSWER(FIRST), REPORT]) expect(history).toContain(seen);
    });
  });

  // A message the outbox handed WhatsApp, reported arrived, as Meta reports it.
  const arrive = async (owner: Owner, state: DurableObjectState, text: string) => {
    const record = (state.storage.kv.get<Array<{ id: string; status: string; payload: { text: string }; providerMessageIds?: (string | null)[] }>>('telegram_final_outbox_v1') ?? [])
      .find(row => row.payload.text === text)!;
    expect(record.status).toBe('accepted');
    const reported = await owner.fetch(new Request('https://telegram-owner/whatsapp-status', { method: 'POST', headers: { 'x-waldo-whatsapp-subject': SUBJECT },
      body: JSON.stringify({ delivered: (record.providerMessageIds ?? []).filter(Boolean).map(id => ({ id, at: Date.now() })) }) }));
    expect(reported.status).toBe(200);
    return record.id;
  };
  for (const [shape, setup] of [['chose WhatsApp first', { surface: 'whatsapp' }], ['has no app', { app: false }]] as const) {
    it(`an owner who ${shape} is on the same chain: a run sees their WhatsApp exchange and an earlier run's WhatsApp message, once`, async () => {
      const name = `one-timeline-chat-first-${setup.app === false ? 'no-app' : 'whatsapp'}`;
      await withOwner(name, async (owner, state) => {
        const jobs = () => loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
        await saysOnWhatsApp(owner, FIRST);
        vi.setSystemTime(NOW + 5 * 60_000);
        model.speak = DELIVERED;
        await jobs().arm({ id: 'follow_up:chat-first:1', kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Look in on the deck.', set_by: 'model' });
        await passes(owner, state, () => wire.whatsappTexts.includes(DELIVERED));
        expect(wire.whatsappTexts.filter(text => text === DELIVERED)).toHaveLength(1);
        // Handed over is not delivered: nothing joins the chain until WhatsApp reports it arrived.
        expect(canonicalRows(state).some(row => row.modelPayload.includes(DELIVERED))).toBe(false);
        const id = await arrive(owner, state, DELIVERED);
        await passes(owner, state, () => canonicalRows(state).some(row => row.modelPayload.includes(DELIVERED)));
        type Runtime = { finalOutbox: { records(): Array<{ id: string }> }; settleFinal(record: object): Promise<void> };
        const chat = (owner as unknown as { setup(kind: string): Runtime }).setup('whatsapp');
        await chat.settleFinal(chat.finalOutbox.records().find(record => record.id === id)!);
        const rows = canonicalRows(state).filter(row => row.modelPayload.includes(DELIVERED));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ role: 'assistant', surface: 'whatsapp', modelProjection: { mode: 'include' } });
        expect(canonicalRows(state).some(row => row.modelPayload.includes(RUN_MARK))).toBe(false);

        vi.setSystemTime(NOW + 10 * 60_000);
        model.speak = '';
        inboxStore(state.storage.sql, Date.now).append({ dedupe_key: `weather:${name}`, occurred_at: Date.now(), body: { kind: 'weather', place: 'Pune', summary: 'rain from noon', for_hour: '2031-04-09T12:00' } });
        const facts = await jobs().factsArrived(0, 'inbox');
        vi.setSystemTime(Math.max(Date.now(), facts.due_at ?? Date.now()) + 1_000);
        await passes(owner, state, () => jobs().get(facts.id)?.status !== 'armed');
        const history = runCalls().at(-1)!.request.messages.slice(0, -1).map(message => message.content).join('\n');
        for (const seen of [FIRST, ANSWER(FIRST), DELIVERED]) expect(history).toContain(seen);
        expect(history).not.toContain(RUN_MARK);
        expect(toldIn(runCalls().at(-1)!)).not.toContain(DELIVERED);
        // The owner's next WhatsApp turn reads it too.
        await saysOnWhatsApp(owner, SECOND);
        expect(chatCalls().at(-1)!.request.messages.map(message => message.content).join('\n')).toContain(DELIVERED);
      }, setup);
    });
  }
  it("a run's Told today keeps a message Waldo sent that its history no longer shows, before any summary carries it", async () => {
    const name = 'one-timeline-told-out-of-window';
    await withOwner(name, async (owner, state) => {
      const jobs = () => loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      await saysOnWhatsApp(owner, FIRST);
      vi.setSystemTime(NOW + 5 * 60_000);
      model.speak = DELIVERED;
      await jobs().arm({ id: 'follow_up:out-of-window:1', kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Look in on the deck.', set_by: 'model' });
      await passes(owner, state, () => wire.whatsappTexts.includes(DELIVERED));
      await arrive(owner, state, DELIVERED);
      await passes(owner, state, () => canonicalRows(state).some(row => row.modelPayload.includes(DELIVERED)));
      model.speak = '';
      // The owner talks on until the delivery is behind the window; no summary is on (compaction off).
      for (let at = 1; at <= 6; at += 1) { vi.setSystemTime(NOW + (5 + at) * 60_000); await saysOnWhatsApp(owner, `Long note ${at}: ${'x'.repeat(900)}`); }

      vi.setSystemTime(NOW + 20 * 60_000);
      inboxStore(state.storage.sql, Date.now).append({ dedupe_key: `weather:${name}`, occurred_at: Date.now(), body: { kind: 'weather', place: 'Pune', summary: 'rain from noon', for_hour: '2031-04-09T12:00' } });
      const facts = await jobs().factsArrived(0, 'inbox');
      vi.setSystemTime(Math.max(Date.now(), facts.due_at ?? Date.now()) + 1_000);
      await passes(owner, state, () => jobs().get(facts.id)?.status !== 'armed');
      const run = runCalls().at(-1)!;
      expect(run.request.messages.slice(0, -1).map(message => message.content).join('\n'), 'the delivery is behind the window').not.toContain(DELIVERED);
      expect(toldIn(run)).toContain(DELIVERED);
    }, { surface: 'whatsapp', env: { WALDO_COMPACTION: 'off', WALDO_HISTORY_BUDGET_TOKENS: '600' } });
  });

  // Once the chain is past the budget and the owner is quiet, only runs read it. A cut that moved with every message Waldo sent
  // would change the first history row each time, so no run would read the history back from the provider's cache.
  it('while the owner is quiet, runs past the history budget keep one cut, so each reads the last one\'s history back', async () => {
    const name = 'one-timeline-quiet-cut';
    await withOwner(name, async (owner, state) => {
      const jobs = () => loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      for (let at = 1; at <= 11; at += 1) { vi.setSystemTime(NOW + at * 60_000); await saysOnWhatsApp(owner, `Long note ${at}: ${'x'.repeat(9_000)}`); }
      const starts: string[] = [];
      for (let run = 1; run <= 3; run += 1) {
        vi.setSystemTime(NOW + (20 + run * 10) * 60_000);
        const said = model.speak = `Update ${run}: ${'y'.repeat(3_500)}`;
        await jobs().arm({ id: `follow_up:quiet:${run}`, kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Look in on the deck.', set_by: 'model' });
        await passes(owner, state, () => wire.whatsappTexts.includes(said));
        await arrive(owner, state, said);
        await passes(owner, state, () => canonicalRows(state).some(row => row.modelPayload.includes(said)));
        const history = runCalls().at(-1)!.request.messages.slice(0, -1).map(message => String(message.content));
        if (run > 1) expect(history.join('\n')).toContain(`Update ${run - 1}:`);
        expect(history.join('\n'), 'the chain is past the budget').not.toContain('Long note 1:');
        starts.push(/Long note \d+/.exec(history.join('\n'))![0]);
      }
      expect(new Set(starts).size, starts.join(', ')).toBe(1);
    }, { surface: 'whatsapp', env: { WALDO_COMPACTION: 'off', WALDO_HISTORY_BUDGET_TOKENS: '20000' } });
  });
});
