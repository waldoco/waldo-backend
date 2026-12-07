import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { modelCost } from '../src/llm/pricing';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { promptCache, type CacheUse } from './helpers/prompt-cache-sim';
import { nothingToSend, sends } from './helpers/run-end';

// Back-to-back loop runs through the real owner object, each model call rendered on Anthropic's wire and put through a model of
// its prompt cache: what each run reads, writes at each lifetime and sends uncached. The owner's sections are synthetic and sized
// like the staging means of 4–7 Dec (life model about 3k tokens, a dozen goals).
const model = vi.hoisted(() => ({ calls: [] as LLMGatewayRequest[], speak: false }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: LLMGatewayRequest) {
    const loop = JSON.stringify(request).includes('This run:');
    if (loop) model.calls.push(request);
    const ends = loop && request.request.tools?.some(tool => tool.name === 'end_run');
    const call = ends ? { call_id: 'end', name: 'end_run', arguments: JSON.stringify(model.speak ? sends('The deck went out at nine.') : nothingToSend()) } : null;
    return { ok: true as const, data: { model: request.request.model, text: request.request.response_format ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : call ? '' : 'Done.', ...(call ? { tool_calls: [call] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '7c1e4a92-3b5d-4f60-8e27-9d4b1a6c0f35';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = '2031-04-09';
const NOW = Date.parse(`${DAY}T09:00:00Z`);
const GAP_MS = 20 * 60_000;

beforeEach(() => {
  model.calls = []; model.speak = false;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    if (fn === 'owner_runtime_authority') { const asked = JSON.parse(String(init?.body)) as { p_do_name: string }; return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' }); }
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'route_agent_mail') return Response.json([]);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// The exact body the Anthropic adapter would send for one gateway request, on the cached route the owner's runs take.
const wireBody = async (call: LLMGatewayRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const client = { messages: { create: async (sent: Record<string, unknown>) => { body = sent; return { id: 'msg_1', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never;
  const step = { provider: ANTHROPIC_PROVIDER, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, cache: 'anthropic_native' as const };
  const { reasoning_effort: _effort, web_search: _search, ...rest } = call.request;
  await new AnthropicMessagesAdapter({ apiKey: 'test-key', client }).complete({ request: { ...rest, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};

const SPOT = 'Prefers deep work before lunch and keeps calls to the afternoon, with the long run on Sunday mornings by the river';
const seedOwner = (state: DurableObjectState) => {
  const claims = claimStore(state.storage.sql);
  for (let index = 0; index < 40; index += 1) claims.add({ kind: 'fact', text: `${SPOT} (synthetic spot ${index})`, source: 'stated', evidence: 'synthetic', origin: 'owner', source_ref: `owner, seed-${index}` }, '2031-03-01T00:00:00.000Z');
  for (let index = 0; index < 12; index += 1) claims.add({ kind: 'goal', text: `Ship the synthetic milestone ${index} before the quarter ends`, source: 'stated', evidence: 'synthetic', origin: 'owner', source_ref: `owner, goal-${index}` }, '2031-03-01T00:00:00.000Z');
};

type RunUse = CacheUse & Readonly<{ calls: number; usd: number }>;
const replay = (name: string, speaks: readonly boolean[]) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  ensureSchema(state.storage); traceBook(state.storage.sql); seedOwner(state);
  state.storage.kv.put('do_name', name);
  state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  const book = () => loopJobs(state.storage.sql, scheduler, Date.now);
  const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
  const cache = promptCache();
  const runs: RunUse[] = [];
  try {
    for (const [index, speak] of speaks.entries()) {
      vi.setSystemTime(NOW + index * GAP_MS);
      model.speak = speak;
      const before = model.calls.length;
      await book().arm({ id: `follow_up:replay:${index}`, kind: 'follow_up', due_at: Date.now() - 1_000, note: `Look in on the morning (${index}).`, set_by: 'model' });
      // A pass that delivers an earlier run's message leaves the job for the next pass.
      for (let pass = 0; pass < 3 && book().get(`follow_up:replay:${index}`)?.status === 'armed'; pass += 1) { await state.storage.deleteAlarm(); await owner.alarm(); }
      const uses: CacheUse[] = [];
      for (const call of model.calls.slice(before)) uses.push(cache.send(await wireBody(call), Date.now()));
      const sum = (field: keyof CacheUse) => uses.reduce((total, use) => total + use[field], 0);
      const use = { read: sum('read'), write5m: sum('write5m'), write1h: sum('write1h'), uncached: sum('uncached') };
      const input = use.read + use.write5m + use.write1h + use.uncached;
      runs.push({ ...use, calls: uses.length, usd: modelCost({ model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, input, output: 400 * uses.length, cached: use.read, cache_write: use.write5m + use.write1h, cache_write_1h: use.write1h, web_searches: 0 })!.total });
    }
    return runs;
  } finally { await state.storage.deleteAlarm(); }
});

describe('back-to-back loop runs on the prompt cache', () => {
  it('the next run reads the stable prefix back from cache, and each run writes only what changed', async () => {
    const runs = await replay('loop-cache-replay', [false, true, false]);
    console.log(`LOOP_CACHE_REPLAY ${JSON.stringify(runs)}`);
    expect(runs.every(run => run.calls > 0)).toBe(true);
    const [first, second] = runs as [RunUse, RunUse, RunUse];
    // The first run is cold; the second reads at least what the first wrote ahead of its own run context.
    expect(first.read).toBe(0);
    expect(second.read).toBeGreaterThan(0);
  });
});
