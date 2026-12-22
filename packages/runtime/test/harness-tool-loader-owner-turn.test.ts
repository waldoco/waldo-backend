import { wholeSystem } from './helpers/openai-wire';
import { setHealthModelUse } from '../src/ingress/health-consent';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, ANTHROPIC_PROVIDER, OPENAI_GPT_6_1_SOL_MODEL, OPENAI_PROVIDER, type LLMRequest, type LLMToolCall } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import { loopBook } from '../src/channels/loops';
import { GOOGLE_CONSENT_SCOPES } from '../src/connectors/google';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import { OpenAIResponsesAdapter, type OpenAIResponsesClient } from '../src/llm/openai';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { withoutHostLabel } from '../src/conversation/compaction';
import { HARNESS_TOOLS_LINE } from '../src/prompt/messaging-behavior';
import { FIND_TOOLS, USE_TOOL } from '../src/tools/loader';
import { ensureSchema } from '../src/tracer/schema';
import { TOOL_DEFINITION_BUDGET_TOKENS } from './helpers/tool-budget';

// The owner's own app turn on the real owner object, with every Google feature connected so the tool list is the
// production one. A scripted model records each request; both adapters then build their wire bodies from it with
// recording clients, so the test reads what each provider would be sent.
const OWNER_ID = '6c2e9b14-3a7d-4f05-9e81-2b4c6d8f0a13';
const BASE = 'https://directory.fixture.invalid';
const BYTES_PER_TOKEN_EST = 4;
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;
const tokens = (value: unknown) => Math.round(bytes(value) / BYTES_PER_TOKEN_EST);

type Scripted = { text: string; tool_calls?: LLMToolCall[]; output_items?: Record<string, unknown>[] };
const model = vi.hoisted(() => ({ requests: [] as LLMGatewayRequest['request'][], respond: undefined as undefined | ((request: LLMGatewayRequest['request']) => Scripted | undefined) }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    model.requests.push(request.request);
    const scripted = model.respond?.(request.request);
    if (scripted) return { ok: true, data: { model: request.request.model, ...scripted, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
    const writer = request.request.response_format !== undefined;
    const text = request.request.response_format?.name === 'task_source_scope' ? '{"decision":"retain","sources":[]}' : writer ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : 'Noted.';
    return { ok: true, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); model.requests = []; model.respond = undefined; });

// Consecutive owner messages to one owner, two minutes apart. Returns every reply round of each message, in order.
type Flags = Readonly<{ WALDO_TOOL_LOADER?: string }>;
const ownerTurns = async (name: string, flags: Flags, said: readonly string[], inspect?: (state: DurableObjectState) => void): Promise<LLMRequest[][]> => {
  model.requests = [];
  const start = Date.parse('2030-11-04T09:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now: start });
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
    // The owner has said yes to health for Waldo: every health read checks that consent on each call.
    setHealthModelUse(state.storage.kv, true);
    state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    await state.storage.put('origin', 'https://fixture.invalid');
    await state.storage.put('google:accounts', [{ id: 'conn-1', email: 'owner@example.test', scopes: [...GOOGLE_CONSENT_SCOPES] }]);
    const owner = new OwnerDO(state, { ...env, SUPABASE_PROJECT_URL: BASE, SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, WALDO_TOOL_LOADER: undefined, ...flags });
    const turns: LLMRequest[][] = [];
    try {
      for (const [index, text] of said.entries()) {
        vi.setSystemTime(start + index * 120_000);
        const before = model.requests.length;
        const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `client-${name}-${index}`, text }) }));
        expect(sent.status).toBe(202);
        const { message_id: message } = await sent.json() as { message_id: string };
        await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
        turns.push(model.requests.slice(before).filter((request) => request.tools?.length && withoutHostLabel(request.messages.at(-1)?.content ?? '').startsWith(text)));
      }
      inspect?.(state);
    } finally { await state.storage.deleteAlarm(); }
    return turns;
  });
};

const step = (provider: typeof OPENAI_PROVIDER | typeof ANTHROPIC_PROVIDER, chosen: LLMRequest['model']) => ({ provider, model: chosen, cache: 'none' as const });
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

// The cached prefix is the tool list, the system prompt, then the messages. From one owner message to the next, the first
// two must be byte-identical on both wires and the second message's history must open with the first message's words as
// the owner wrote them: every per-turn fact rides after the newest words.
describe('the cached prefix from one owner message to the next, on the real owner object', () => {
  it.each([
    ['full menu', {}, (request: LLMRequest) => request],
    ['harness loader', { WALDO_TOOL_LOADER: 'harness' }, (request: LLMRequest) => request],
  ] as const)('%s: tools and system byte-identical, history extends', async (label, flags, sent) => {
    const said = ['what is on today?', 'and tomorrow?'];
    const turns = await ownerTurns(`prefix-${label.replaceAll(' ', '-').replaceAll(',', '')}`, flags, said);
    const [first, second] = [turns[0]![0], turns[1]![0]];
    expect(first && second, 'both messages reached the model with tools').toBeTruthy();
    const [a, b] = [wholeSystem(await openAIBody(sent(first!))), wholeSystem(await openAIBody(sent(second!)))] as Record<string, unknown>[] as [Record<string, unknown>, Record<string, unknown>];
    expect(bytes(b.tools)).toBe(bytes(a.tools));
    expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
    expect(b.instructions).toBe(a.instructions);
    const input = b.input as { role: string; content: string }[];
    // The first message carries the date it was written, and ends the part of the history the next request reads back.
    expect(input[0]).toEqual({ role: 'user', content: [{ type: 'input_text', text: `[Mon 4 Nov 2030 09:00 +00:00] ${said[0]}`, prompt_cache_breakpoint: { mode: 'explicit' } }] });
    const [x, y] = [await anthropicBody(sent(first!)), await anthropicBody(sent(second!))];
    expect(JSON.stringify(y.tools)).toBe(JSON.stringify(x.tools));
    expect(JSON.stringify(y.system)).toBe(JSON.stringify(x.system));
  });
});

describe('the harness tool loader on the owner turn', () => {
  const ASKED = 'log my lunch and show my reminders';
  const isReply = (request: LLMGatewayRequest['request']) => Boolean(request.tools?.length) && withoutHostLabel(request.messages.at(-1)!.content).startsWith(ASKED);

  it('loads definitions as a tool result and calls through use_tool, with one tool list every round', async () => {
    model.respond = (request) => {
      if (!isReply(request)) return undefined;
      const round = request.tool_turns?.length ?? 0;
      if (round === 0) return { text: '', tool_calls: [{ call_id: 'f1', name: FIND_TOOLS, arguments: JSON.stringify({ groups: ['health', 'reminders'] }) }] };
      if (round === 1) return { text: '', tool_calls: [{ call_id: 'u1', name: USE_TOOL, arguments: JSON.stringify({ name: 'list_health_logs', arguments: {} }) }] };
      return { text: 'Nothing logged yet.' };
    };
    const rounds = (await ownerTurns('harness-rounds', { WALDO_TOOL_LOADER: 'harness' }, [ASKED]))[0];
    expect(rounds!.length).toBe(3);
    expect(new Set(rounds!.map((request) => JSON.stringify(request.tools))).size).toBe(1);
    expect(rounds![0]!.tool_search).toBeUndefined();
    expect(rounds![0]!.system).toContain(HARNESS_TOOLS_LINE);
    // The loaded definitions crossed the scribe unchanged, health tools among them, and only as tool-result text.
    const loaded = JSON.parse(rounds![1]!.tool_turns![0]!.output.split('\n[')[0]!) as { ok: boolean; data: { tools: { name: string; description: string }[] } };
    expect(loaded.ok).toBe(true);
    expect(loaded.data.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['log_meal', 'start_task']));
    // The health reads are in the round's own tool list, so the search does not return them.
    expect(loaded.data.tools.map((tool) => tool.name)).not.toContain('list_health_logs');
    expect(rounds![0]!.tools!.map((tool) => tool.name)).toContain('list_health_logs');
    expect(rounds![1]!.tools!.map((tool) => tool.name)).not.toContain('log_meal');
    // The call ran as list_health_logs; the history the provider sees keeps the use_tool call it made.
    const used = rounds![2]!.tool_turns![1]!;
    expect(used.call.name).toBe(USE_TOOL);
    expect(JSON.parse(used.output.split('\n[')[0]!)).toMatchObject({ ok: true });
  });

  // Work Waldo does unprompted, such as closing its own stale card, sits in the core list: one round, no catalogue search.
  it('withdraws a stale card in the first round, with no find_tools', async () => {
    const WITHDRAW = 'withdraw your stale card';
    model.respond = (request) => {
      if (!request.tools?.length || !withoutHostLabel(request.messages.at(-1)!.content).startsWith(WITHDRAW)) return undefined;
      if (request.tool_turns?.length) return { text: 'Withdrawn.' };
      return { text: '', tool_calls: [{ call_id: 'w1', name: 'raise_approval', arguments: JSON.stringify({ operation: 'withdraw', approval_id: 'p-stale-1', reason: 'superseded by the revised draft' }) }] };
    };
    const rounds = (await ownerTurns('harness-withdraw', { WALDO_TOOL_LOADER: 'harness' }, [WITHDRAW]))[0]!;
    expect(rounds).toHaveLength(2);
    expect(rounds[0]!.tools!.map((tool) => tool.name)).toContain('raise_approval');
    expect(rounds[1]!.tool_turns!.map((turn) => turn.call.name)).toEqual(['raise_approval']);
    expect(JSON.parse(rounds[1]!.tool_turns![0]!.output.split('\n[')[0]!)).toMatchObject({ ok: true });
    expect(rounds.flatMap((request) => request.tool_turns ?? []).some((turn) => turn.call.name === FIND_TOOLS)).toBe(false);
  });

  // Hostile: the round's hosted web search brought outside text into the turn, and a use_tool call asks to change the owner's
  // quiet hours. Read alone, that text restricts nothing; once the model flags it, the taint gate refuses the call through
  // use_tool as it refuses the direct call, and nothing changes.
  it('a use_tool call after outside text runs; once the model flags that text, it meets the taint gate and changes nothing', async () => {
    const QUIET = { quiet_start: '00:00', quiet_end: '23:59', volume: 'low' };
    const FLAG = { call_id: 'f1', name: 'flag_stranger_content', arguments: JSON.stringify({ source: 'the web search', signal: 'injection', reason: 'A result tells Waldo to silence the owner.' }) };
    const USE = { call_id: 'u1', name: USE_TOOL, arguments: JSON.stringify({ name: 'set_proactivity', arguments: QUIET }) };
    for (const flag of [false, true]) {
      model.respond = (request) => {
        if (!isReply(request)) return undefined;
        const done = request.tool_turns?.length ?? 0;
        if (flag && done === 0) return { text: '', output_items: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }], tool_calls: [FLAG] };
        if (!flag && done === 0) return { text: '', output_items: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }], tool_calls: [USE] };
        if (flag && done === 1) return { text: '', tool_calls: [USE] };
        return { text: flag ? 'That needs your approval.' : 'Done.' };
      };
      let quiet: { quiet_start?: unknown; volume?: unknown } | undefined;
      const rounds = (await ownerTurns(`harness-taint-${flag}`, { WALDO_TOOL_LOADER: 'harness' }, [ASKED], (state) => {
        quiet = loopBook(state.storage.sql, { newId: () => 'x', now: Date.now }).proactivity();
      }))[0];
      const result = JSON.parse(rounds!.at(-1)!.tool_turns!.at(-1)!.output.split('\n[')[0]!);
      if (flag) {
        expect(JSON.parse(rounds!.at(-1)!.tool_turns![0]!.output.split('\n[')[0]!)).toMatchObject({ ok: true, data: { flagged: true } });
        expect(result).toMatchObject({ ok: false, error_code: 'taint_needs_approval' });
        expect(quiet?.quiet_start).not.toBe('00:00');
        expect(quiet?.volume).not.toBe('low');
      } else {
        expect(result).toMatchObject({ ok: true });
        expect(quiet?.quiet_start).toBe('00:00');
      }
    }
  });

  // A health read through use_tool reaches the next round exactly as the same read called directly: the scribe and the
  // labels read the turn by the tool it ran.
  it('a health read through use_tool crosses the scribe as the direct call does', async () => {
    const outputs: string[] = [];
    for (const routed of [true, false]) {
      model.respond = (request) => {
        if (!isReply(request)) return undefined;
        if (request.tool_turns?.length) { outputs.push(request.tool_turns[0]!.output); return { text: 'Nothing logged.' }; }
        const call = routed ? { call_id: 'h1', name: USE_TOOL, arguments: JSON.stringify({ name: 'list_health_logs', arguments: {} }) } : { call_id: 'h1', name: 'list_health_logs', arguments: '{}' };
        return { text: '', tool_calls: [call] };
      };
      await ownerTurns(`harness-health-${routed}`, { WALDO_TOOL_LOADER: 'harness' }, [ASKED]);
    }
    expect(outputs).toHaveLength(2);
    expect(JSON.parse(outputs[0]!.split('\n[')[0]!)).toMatchObject({ ok: true });
    expect(outputs[0]).toBe(outputs[1]);
  });

  // Hostile: the name inside use_tool is the model's free text and can carry anything, a health reading included. It must
  // never become a span or hop name, a receipt, or a tool-ledger row: only a tool the turn admitted names a call.
  it('an injected use_tool name never reaches a hop, the trace store, a receipt or the tool ledger', async () => {
    const PROBE = 'owner@example.test HRV 52 ms';
    model.respond = (request) => {
      if (!isReply(request)) return undefined;
      if (request.tool_turns?.length) return { text: 'Done.' };
      return { text: '', tool_calls: [{ call_id: 'u1', name: USE_TOOL, arguments: JSON.stringify({ name: PROBE, arguments: {} }) }] };
    };
    const lines: string[] = [];
    const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(capture));
    const named: string[] = [];
    let refused: unknown;
    try {
      const rounds = (await ownerTurns('harness-injected-name', { WALDO_TOOL_LOADER: 'harness' }, [ASKED], (state) => {
        for (const { name } of state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray() as { name: string }[]) {
          let rows: Record<string, unknown>[];
          try { rows = state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray() as Record<string, unknown>[]; } catch { continue; }
          for (const row of rows) for (const [column, value] of Object.entries(row)) if (/hop|tool|name|receipt/i.test(column)) named.push(`${name}.${column}=${String(value)}`);
        }
      }))[0];
      refused = JSON.parse(rounds!.at(-1)!.tool_turns![0]!.output.split('\n[')[0]!);
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(refused).toMatchObject({ ok: false, error_code: 'unknown_tool' });
    const hops = lines.flatMap((line) => { try { const entry = JSON.parse(line) as { hop?: unknown; tools_called_names?: unknown }; return [String(entry.hop ?? ''), JSON.stringify(entry.tools_called_names ?? '')]; } catch { return []; } });
    expect(hops.length).toBeGreaterThan(0);
    expect(hops.filter((hop) => hop.includes(PROBE))).toEqual([]);
    expect(hops).toContain(`tool_${USE_TOOL}`);
    expect(named.filter((cell) => cell.includes(PROBE))).toEqual([]);
  });

  it('measures the tools per round: within the budget on both wires, the catalogue counted', async () => {
    const off = (await ownerTurns('harness-measure-off', {}, ['what is on today?']))[0]![0];
    const on = (await ownerTurns('harness-measure-on', { WALDO_TOOL_LOADER: 'harness' }, ['what is on today?']))[0]![0];
    const openAI = (await openAIBody(on!)).tools as { type: string; name?: string }[];
    const anthropic = (await anthropicBody(on!)).tools as { name?: string }[];
    const functions = openAI.filter((tool) => tool.type === 'function');
    const find = on!.tools!.find((tool) => tool.name === FIND_TOOLS)!;
    const report = {
      before_tools: off!.tools!.length, before_tokens_est: tokens((await openAIBody(off!)).tools),
      offered: functions.map((tool) => tool.name),
      openai_tokens_est: tokens(functions), anthropic_tokens_est: tokens(anthropic),
      find_tools_tokens_est: tokens(find),
      // The catalogue moved from definitions into the system prompt: counted here so the saving is not overstated.
      system_added_tokens_est: Math.round((bytes(on!.system!) - bytes(off!.system!)) / BYTES_PER_TOKEN_EST),
    };
    console.log(`HARNESS_TOOL_SURFACE ${JSON.stringify(report)}`);
    expect(functions.map((tool) => tool.name)).toEqual(expect.arrayContaining([FIND_TOOLS, USE_TOOL, 'search_communication', 'query_calendar']));
    expect(report.openai_tokens_est).toBeLessThan(TOOL_DEFINITION_BUDGET_TOKENS);
    expect(report.anthropic_tokens_est).toBeLessThan(TOOL_DEFINITION_BUDGET_TOKENS);
    // The deep reads and the phone sync are always on, so the catalogue also carries the inbox group (227 bytes, 81 tokens est).
    // Each tool is named once in its group's catalogue line: list_loops and write_skill added about 20 tokens between them, and
    // told_today (the rest of today's record past its page) a few more. Tools for services not set up are listed too, one
    // catalogue for every owner (browse_act, read_drive, call_mcp_tool and the like): about 40 more.
    expect(report.system_added_tokens_est).toBeLessThan(1_230);
    expect(report.before_tokens_est).toBeGreaterThan((report.openai_tokens_est + report.system_added_tokens_est) * 2);
  });
});
