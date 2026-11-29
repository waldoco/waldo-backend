import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import config from '../wrangler.jsonc?raw';
import { parseJsonc } from '../../../scripts/jsonc.mjs';
import { flatConfig } from '../../../scripts/wrangler-vars.mjs';
import { appSubjectFor } from '../src/channels/app-api';
import { GOOGLE_CONSENT_SCOPES } from '../src/connectors/google';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER, OPENAI_PROVIDER, TOOL_PERMISSIONS, triggerTypeSchema, WALDO_CHAT_MODEL, type ConversationEntry, type LLMRequest, type ToolName } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { ConversationStore } from '../src/channels/conversation-store';
import { GENERAL_WAKE_TOOLS } from '../src/channels/wake';
import { ownerJobAdmission } from '../src/identity/surface-owner-admission';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import { OpenAIResponsesAdapter, type OpenAIResponsesClient } from '../src/llm/openai';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { endRunHandler } from '../src/tools/live/end-run';

// The provider caches a prompt by its exact leading bytes: tools, then the system text, then the messages. Two runs of the
// same kind for the same owner must send the same tools and system bytes whatever the clock, the facts or the message, so
// the second run reads what the first wrote. Only what is current for this run may differ, and it rides the messages.
// The owner's own chat runs through the real owner object with staging's switches; its model is a recording stub.
const chat = vi.hoisted(() => ({ requests: [] as LLMRequest[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete({ request }) {
    const done = (text: string) => ({ ok: true as const, data: { model: request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.response_format) return done(request.response_format.name === 'task_source_scope' ? '{"decision":"retain","sources":[]}' : '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    if (!request.tools?.length) return done('Noted.');
    chat.requests.push(request);
    return done('Here is what I see.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');
const STAGING = (flatConfig(parseJsonc(config)) as { env: { staging: { vars: Record<string, string> } } }).env.staging.vars;
// Identity, channel and deploy-label vars are the test pool's own; everything that shapes the owner's model request is staging's.
const settings = Object.fromEntries(Object.entries(STAGING).filter(([key]) => !/^(IMESSAGE_|WHATSAPP_|WALDO_OWNER_|WALDO_PUBLIC_ORIGIN|GMAIL_PUSH|PHOTON_|LANGFUSE_|WALDO_EGRESS|WALDO_COST_LEDGER|AGENT_MAIL|WALDO_RELEASE|WALDO_ENVIRONMENT)/.test(key)));
const CHAT_OWNER = '6c2e9b14-3a7d-4f05-9e81-2b4c6d8f0a77';

// Two app messages hours apart; returns the first model request of each.
const twoChatTurns = async (name: string, turns: ReadonlyArray<Readonly<{ at: string; text: string }>>): Promise<LLMRequest[]> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const args = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'app_session_authority') return Response.json({ owner_id: CHAT_OWNER, do_name: args.p_do_name, session_hash: args.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: CHAT_OWNER, auth_user_id: CHAT_OWNER, do_name: args.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'health_context_read') return Response.json(null);
    return new Response('unexpected', { status: 500 });
  });
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql);
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    await state.storage.put('origin', 'https://fixture.invalid');
    await state.storage.put('google:accounts', [{ id: 'conn-1', email: 'owner@example.test', scopes: [...GOOGLE_CONSENT_SCOPES] }]);
    const owner = new OwnerDO(state, { ...env, ...settings, SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret',
      ANTHROPIC_API_KEY: 'sk-ant-api03-synthetic-fixture-0000000000000000000000', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    const firsts: LLMRequest[] = [];
    try {
      for (const [index, turn] of turns.entries()) {
        vi.setSystemTime(Date.parse(turn.at));
        const from = chat.requests.length;
        const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `client-${name}-${index}`, text: turn.text }) }));
        expect(sent.status).toBe(202);
        const { message_id: message } = await sent.json() as { message_id: string };
        await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
        expect(chat.requests.length).toBeGreaterThan(from);
        firsts.push(chat.requests[from]!);
      }
      return firsts;
    } finally { await state.storage.deleteAlarm(); }
  });
};

const OWNER = '10000000-0000-0000-0000-000000000077';
const time = async <T,>(_hop: string, work: () => Promise<T>) => work();
const allowed = (name: string) => triggerTypeSchema.options.filter((trigger) => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(name));

const responder = () => {
  const fake = (name: string) => ({ name: name as ToolName, description: `The ${name} tool.`, schema: z.object({}).passthrough(), trigger_allowlist: allowed(name),
    handle: async () => ({ ok: true as const, data: { done: name }, source_taint: null }) });
  const tools = [...GENERAL_WAKE_TOOLS.filter((name) => name !== 'get_context').map(fake), endRunHandler];
  const requests: LLMRequest[] = [];
  const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
    requests.push(request);
    return { ok: true, data: { model: request.model, text: request.response_format ? '{}' : 'SKIP', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const saved: ConversationEntry[] = [];
  const store: ConversationStore = { load: async () => ({ entries: [...saved], leafId: saved.at(-1)?.id ?? null }), save: async (rows) => { saved.push(...rows); } };
  const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture', toolLoader: 'harness' }];
  args[1] = store; args[5] = tools as never; args[7] = false; args[10] = gateway;
  args[21] = { jobHost: { admit: async () => ownerJobAdmission({ lookup: async () => ({ ownerId: OWNER, bindingRef: 'runtime:owner-demo', revision: '5', physicalDoId: 'actual-do' }),
    expectedPhysicalDoId: 'actual-do', job: 'heartbeat', occurrenceKey: `heartbeat:${crypto.randomUUID()}`, occurredAt: Date.now() - 1 }), chain: (_admission, surfaceChain) => surfaceChain } };
  const owner = createOwnerResponder(...args);
  // One wake: the time and what changed are this run's own; everything else is the owner's standing state.
  const wake = async (id: string, at: string, changed: string): Promise<LLMRequest> => {
    vi.setSystemTime(Date.parse(at));
    const from = requests.length;
    await owner.prompt(id, 'telegram-9', `[Waldo's own wake, ${at}.]\n\nWhat changed since the last look:\n${changed}`, time, 'telegram', GENERAL_WAKE_TOOLS, undefined, undefined, '', 'external', 'plans', undefined, undefined, true);
    const first = requests.slice(from).find((request) => !request.response_format);
    expect(first).toBeDefined();
    return first!;
  };
  return { wake };
};

const anthropicWire = async (request: LLMRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const client = { messages: { create: async (sent: Record<string, unknown>) => { body = sent; return { id: 'msg_1', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never;
  const step = { provider: ANTHROPIC_PROVIDER, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, cache: 'anthropic_native' as const };
  const { reasoning_effort: _effort, web_search: _search, ...rest } = request;
  await new AnthropicMessagesAdapter({ apiKey: 'test-key', client }).complete({ request: { ...rest, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};

const openaiWire = async (request: LLMRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const create = async (sent: Record<string, unknown>) => { body = sent; return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], output_text: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }; };
  const step = { provider: OPENAI_PROVIDER, model: WALDO_CHAT_MODEL, cache: 'none' as const };
  const { web_search: _search, ...rest } = request;
  await new OpenAIResponsesAdapter({ apiKey: 'synthetic-key-0123456789', client: { responses: { create } } as unknown as OpenAIResponsesClient })
    .complete({ request: { ...rest, model: WALDO_CHAT_MODEL }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};

// Everything the provider reads before the first message: on Anthropic the tools and every system block up to and
// including the last one carrying a cache marker; on OpenAI the tools and the instructions.
const anthropicPrefix = (body: Record<string, unknown>): string => {
  const system = typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : (body.system as Array<Record<string, unknown>> | undefined) ?? [];
  const marked = system.map((block) => block.cache_control !== undefined).lastIndexOf(true);
  return JSON.stringify({ tools: body.tools ?? [], system: system.slice(0, marked + 1) });
};
const openaiPrefix = (body: Record<string, unknown>): string => JSON.stringify({ tools: body.tools ?? [], instructions: body.instructions });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); chat.requests = []; });

describe('the cached prefix', () => {
  it('two wakes for one owner, hours apart with different news, send the same tools and system bytes on both providers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { wake } = responder();
    const morning = await wake('intervention-review:prefix-1', '2026-11-28T09:30', '- New mail from Ana: board deck by Thursday.');
    const evening = await wake('intervention-review:prefix-2', '2026-11-28T17:45', '- The 18:00 call moved to 19:30.\n- Last night is scored.');
    const [a1, a2] = [await anthropicWire(morning), await anthropicWire(evening)];
    expect(JSON.stringify(a1.system)).toContain('cache_control');
    expect(anthropicPrefix(a2)).toBe(anthropicPrefix(a1));
    const [o1, o2] = [await openaiWire(morning), await openaiWire(evening)];
    expect(openaiPrefix(o2)).toBe(openaiPrefix(o1));
  });

  it('two owner chat turns on staging switches, hours apart with different words, send the same tools and system bytes on both providers', async () => {
    const [morning, evening] = await twoChatTurns('prompt-prefix-chat', [
      { at: '2030-11-04T09:00:00Z', text: 'plan my day' },
      { at: '2030-11-04T16:20:00Z', text: 'how did the afternoon go?' },
    ]);
    const [a1, a2] = [await anthropicWire(morning!), await anthropicWire(evening!)];
    expect(JSON.stringify(a1.system)).toContain('cache_control');
    expect(anthropicPrefix(a2)).toBe(anthropicPrefix(a1));
    const [o1, o2] = [await openaiWire(morning!), await openaiWire(evening!)];
    expect(openaiPrefix(o2)).toBe(openaiPrefix(o1));
  });
});
