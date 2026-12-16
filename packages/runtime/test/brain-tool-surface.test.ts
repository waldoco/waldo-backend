import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, ANTHROPIC_PROVIDER, OPENAI_GPT_6_1_SOL_MODEL, OPENAI_PROVIDER, toolNameSchema, type LLMRequest } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import { GOOGLE_CONSENT_SCOPES } from '../src/connectors/google';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import { OpenAIResponsesAdapter, type OpenAIResponsesClient } from '../src/llm/openai';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { MESSAGING_BEHAVIOR, TOOL_SEARCH_LINE } from '../src/prompt/messaging-behavior';
import { BRAIN_NAMESPACES, TOOL_RECORDS, offeredPlacement } from '../src/tools/records';
import { ensureSchema } from '../src/tracer/schema';
import { toolDefinitions } from '../src/conversation/tool-loop';
import { delegateTaskHandler } from '../src/conversation/subagent';
import { browseActHandler, browsePageHandler } from '../src/tools/live/browser';
import { readDriveHandler } from '../src/tools/live/drive';
import { TASK_PROFILE_SPECS } from '../src/tasks/profiles';
import { runTaskAttempt, type TaskBrainPort } from '../src/tasks/worker-loop';
import config from '../wrangler.jsonc?raw';
import { parseJsonc } from '../../../scripts/jsonc.mjs';
import { flatConfig } from '../../../scripts/wrangler-vars.mjs';

// The brain's tool surface on a real owner turn: an app message to an owner with every Google feature connected, so the
// tool list is the production one. The scripted model records the request; both adapters then build their wire bodies
// from it with recording clients, so the test measures what each provider would be sent and what its model would see.
const OWNER_ID = '6c2e9b14-3a7d-4f05-9e81-2b4c6d8f0a13';
const BASE = 'https://directory.fixture.invalid';
const ASKED = 'what is on today?';
// Tool definitions are JSON: about four UTF-8 bytes per token, the same estimate the turn trace logs (tools_tokens_est).
const BYTES_PER_TOKEN_EST = 4;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

type Scripted = { text: string; tool_calls?: { call_id: string; name: string; arguments: string }[]; output_items?: Record<string, unknown>[] };
const model = vi.hoisted(() => ({ requests: [] as LLMGatewayRequest['request'][], respond: undefined as undefined | ((request: LLMGatewayRequest['request']) => Promise<Scripted | undefined>) }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    model.requests.push(request.request);
    const scripted = await model.respond?.(request.request);
    if (scripted) return { ok: true, data: { model: request.request.model, ...scripted, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
    const writer = request.request.response_format !== undefined;
    const text = request.request.response_format?.name === 'task_source_scope' ? '{"decision":"retain","sources":[]}' : writer ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : 'Noted.';
    return { ok: true, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); model.requests = []; model.respond = undefined; });

const ownerReply = async (name: string, settings: Readonly<Record<string, string>> = {}): Promise<LLMRequest> => {
  model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-11-04T09:00:00Z') });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const args = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: args.p_do_name, session_hash: args.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: args.p_do_name, state_version: 1, admission_revision: '5' });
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
    const owner = new OwnerDO(state, { ...env, SUPABASE_PROJECT_URL: BASE, SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, ...settings });
    try {
      const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `client-${name}`, text: ASKED }) }));
      expect(sent.status).toBe(202);
      const { message_id: message } = await sent.json() as { message_id: string };
      await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
      const reply = model.requests.find(request => request.tools?.length && JSON.stringify(request.messages.at(-1)?.content ?? '').includes(ASKED));
      expect(reply, 'the owner turn reached the model with tools').toBeDefined();
      return reply!;
    } finally { await state.storage.deleteAlarm(); }
  });
};

const step = (provider: typeof OPENAI_PROVIDER | typeof ANTHROPIC_PROVIDER, model: LLMRequest['model']) => ({ provider, model, cache: 'none' as const });
const openAIBody = async (request: LLMRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const client = { responses: { create: async (sent: Record<string, unknown>) => { body = sent; return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } }; } } } as unknown as OpenAIResponsesClient;
  const at = step(OPENAI_PROVIDER, OPENAI_GPT_6_1_SOL_MODEL);
  await new OpenAIResponsesAdapter({ apiKey: 'synthetic-key-0123456789', client }).complete({ request: { ...request, model: OPENAI_GPT_6_1_SOL_MODEL }, route: { trigger: 'user_message', primary: at, fallback: [], floor: 'template' }, step: at, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};
const anthropicBody = async (request: LLMRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const client = { messages: { create: async (sent: Record<string, unknown>) => { body = sent; return { id: 'msg_1', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never;
  const at = step(ANTHROPIC_PROVIDER, ANTHROPIC_CLAUDE_OPUS_5_5_MODEL);
  const { reasoning_effort: _effort, web_search: _search, ...rest } = request;
  await new AnthropicMessagesAdapter({ apiKey: 'test-key', client }).complete({ request: { ...rest, model: ANTHROPIC_CLAUDE_OPUS_5_5_MODEL }, route: { trigger: 'user_message', primary: at, fallback: [], floor: 'template' }, step: at, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};

type WireTool = Record<string, unknown> & { type?: string; name?: string; tools?: WireTool[]; defer_loading?: boolean };
// What the model sees before any search: OpenAI shows core functions and each namespace's name and description, not the
// functions inside it; Anthropic shows every tool without defer_loading, the search tool included.
const openAIVisible = (tools: readonly WireTool[]) => tools.filter((tool) => tool.type !== 'web_search').map((tool) => tool.type === 'namespace' ? { ...tool, tools: undefined } : tool);
const anthropicVisible = (tools: readonly WireTool[]) => tools.filter((tool) => tool.defer_loading !== true);

describe('the brain tool surface', () => {
  it('places every tool once: a bounded core, the rest in namespaces of fewer than ten', () => {
    expect(Object.keys(TOOL_RECORDS).sort()).toEqual([...toolNameSchema.options].sort());
    const core = Object.entries(TOOL_RECORDS).filter(([, record]) => record.brain === 'core').map(([name]) => name);
    expect(core.length).toBeLessThanOrEqual(22);
    // A background task the model cannot see is one it never starts: off the core for the budget, its namespace line names it.
    expect(BRAIN_NAMESPACES[TOOL_RECORDS.start_task.brain as keyof typeof BRAIN_NAMESPACES]).toContain('start_task');
    for (const namespace of Object.keys(BRAIN_NAMESPACES)) {
      // The guide's limit is on the functions deferred into a namespace; a tool offered in full is never deferred into it.
      const members = Object.entries(TOOL_RECORDS).filter(([name, record]) => record.brain === namespace && offeredPlacement(name) !== 'core').length;
      expect(members, namespace).toBeGreaterThan(0);
      expect(members, namespace).toBeLessThan(10);
    }
  });

  // delegate_task points at start_task for work that outlives the reply. Under tool search start_task sits in a namespace
  // the model may not have loaded, so the pointer names that namespace's routing line, which names start_task.
  it('delegate_task\'s pointer to start_task says where start_task is found', () => {
    const delegate = delegateTaskHandler(async () => ({ ok: true, text: '' }) as never).description;
    const place = TOOL_RECORDS.start_task.brain;
    expect(delegate).toContain('start_task');
    if (place !== 'core') expect(delegate.toLowerCase()).toContain(BRAIN_NAMESPACES[place].split(':')[0]!.toLowerCase());
  });

  // A tool the behaviour text names must be findable: loaded up front, or named in its namespace's routing line.
  it('keeps every tool the prompt names in the core or in its namespace description', () => {
    const named = [...new Set([...MESSAGING_BEHAVIOR.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((match) => match[0]))].filter((word) => toolNameSchema.safeParse(word).success);
    expect(named.length).toBeGreaterThan(10);
    for (const tool of named) {
      const place = offeredPlacement(tool);
      if (place !== 'core') expect(BRAIN_NAMESPACES[place], `${tool} in ${place}`).toContain(tool);
    }
  });

  // The loader's off path, kept in code as its rollback: every tool up front.
  it('with the loader off, the request and both wire bodies carry every tool up front, non-strict, with no provider tool search', async () => {
    const request = await ownerReply('tool-surface-off', { WALDO_TOOL_LOADER: 'off' });
    expect(request.tool_search).toBeUndefined();
    expect(request.tools!.some((tool) => tool.namespace !== undefined || tool.defer_loading !== undefined)).toBe(false);
    expect(request.system).not.toContain(TOOL_SEARCH_LINE);
    const openAI = (await openAIBody(request)).tools as WireTool[];
    expect(openAI.filter((tool) => tool.type !== 'web_search')).toEqual(request.tools!.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })));
    const anthropic = (await anthropicBody(request)).tools as WireTool[];
    expect(anthropic).toEqual(request.tools!.map((tool) => ({ name: tool.name, description: tool.description, input_schema: { ...tool.parameters, type: 'object' } })));
  });

  // A worker round sends every tool of its profile, with no tool search, so
  // each profile's round is pinned at its measured size plus a small margin, and growing it is a decision, not drift. The
  // owner has MCP reads on, and browsing and Drive reads (long tools, added from their handlers where the owner's round does
  // not carry them), so every profile tool is in the round.
  it('a task worker\'s round stays within the size pinned for its profile', async () => {
    const mcp = JSON.stringify([{ name: 'gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1', auth: 'google' }, { name: 'calendar', url: 'https://calendarmcp.googleapis.com/mcp/v1', auth: 'google' }, { name: 'drive', url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'google' }]);
    // The loader off puts every owner tool's definition in the request, which the profiles are cut from.
    const request = await ownerReply('tool-surface-worker', { WALDO_TOOL_LOADER: 'off', DRIVE_READS: '1', MCP_READ_INTENTS: '1', WALDO_MCP_SERVERS: mcp });
    const long = toolDefinitions([browsePageHandler(undefined, undefined, undefined), browseActHandler(undefined, undefined, undefined), readDriveHandler(undefined as never, true, true)]);
    const owned = [...request.tools!, ...long.filter((tool) => !request.tools!.some((held) => held.name === tool.name))];
    // Health revision 24 grew both by about 120 tokens: every WHOOP number readable in get_health, its stored kinds in query_health.
    // The owner's round now carries browse_page and browse_act whatever is configured, so the profiles measure the owner's own
    // definitions of them (the owner browser's, about 75 tokens longer than the plain handlers'), as a worker is given.
    const PINNED = { reader: { openai: 6_720, anthropic: 6_540 }, errand: { openai: 8_230, anthropic: 8_050 } } as const;
    const measured: Record<string, { openai: number; anthropic: number }> = {};
    for (const profile of ['reader', 'errand'] as const) {
      const tools = owned.filter((tool) => TASK_PROFILE_SPECS[profile].tools.includes(tool.name as never));
      expect(tools.map((tool) => tool.name).sort(), profile).toEqual([...TASK_PROFILE_SPECS[profile].tools].sort());
      let sent: LLMRequest['tools'];
      const ticket = { jobId: `job_${profile}`, attempt: 1, token: 'tok' };
      const brain: TaskBrainPort = {
        claim: async () => ({ jobId: ticket.jobId, profile, brief: { title: 'Size', goal: 'Measure.', context: '', done_when: 'Now.', effort: 'standard', timezone: 'UTC', started_at: 0 }, tools, mutations: [], turns: [], seq: 0, deadlineAt: Date.now() + 3_600_000, roundsUsed: 0, ownerRef: 'owner-1' }),
        tool: async () => 'fenced', checkpoint: async () => 'ok', report: async () => 'accepted', heartbeat: async () => true, spent: async () => undefined,
      };
      await runTaskAttempt(ticket, { brain, sliceEnd: Date.now() + 60_000, model: async ({ tools: round }) => {
        sent = round ? [...round] : undefined;
        return { response: { text: '', tool_calls: [{ call_id: 'f', name: 'finish_task', arguments: JSON.stringify({ status: 'done', summary: 'Measured.', findings: [], proposals: [], left: [] }) }] }, event: { trace: 'task:size', hop: 'llm_task', ms: 0, ok: true } };
      } });
      expect(sent!.map((tool) => tool.name)).toContain('finish_task');
      const round = { ...request, tools: sent };
      measured[profile] = {
        openai: Math.round(bytes(openAIVisible((await openAIBody(round)).tools as WireTool[])) / BYTES_PER_TOKEN_EST),
        anthropic: Math.round(bytes(anthropicVisible((await anthropicBody(round)).tools as WireTool[])) / BYTES_PER_TOKEN_EST),
      };
    }
    console.log(`TASK_WORKER_ROUND ${JSON.stringify(measured)}`);
    for (const profile of ['reader', 'errand'] as const) {
      expect(measured[profile]!.openai, `${profile} openai`).toBeLessThanOrEqual(PINNED[profile].openai);
      expect(measured[profile]!.anthropic, `${profile} anthropic`).toBeLessThanOrEqual(PINNED[profile].anthropic);
    }
  });

  // A round after a search replays the provider's search items, and an OpenAI tool_search_output carries the loaded
  // definitions: health tools among them. The scribe reads each tool turn whole, so it must pass them unchanged.
});

// Both environments load tools through the harness (find_tools/use_tool), the same on any provider.
it('staging and production load tools through the harness', () => {
  const parsed = flatConfig(parseJsonc(config)) as { vars: Record<string, string>; env: { staging: { vars: Record<string, string> } } };
  expect(parsed.env.staging.vars.WALDO_TOOL_LOADER).toBe('harness');
  expect(parsed.vars.WALDO_TOOL_LOADER).toBe('harness');
});
