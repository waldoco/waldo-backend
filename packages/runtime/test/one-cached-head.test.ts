// One cached head for the owner's chat and the runs Waldo starts: the same tools, the same system text and the same history,
// so a run reads back what the chat wrote and the chat reads back what a run kept warm. Real owner object and loop over about
// 100K tokens of the owner's own chain; the model is scripted, and every call is rendered on Anthropic's wire (effort
// included) and put through a model of its prompt cache.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import { reminderBook } from '../src/channels/reminders';
import { traceBook } from '../src/channels/harness';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import { modelCost } from '../src/llm/pricing';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { memoryFiles, writeAsWaldo } from '../src/memory/memory-files';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { promptCache, type CacheUse } from './helpers/prompt-cache-sim';
import { nothingToSend } from './helpers/run-end';

const RUN_MARK = 'This run:';
const model = vi.hoisted(() => ({ calls: [] as Array<Readonly<{ call: LLMGatewayRequest; at: number }>> }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(call: LLMGatewayRequest) {
    const { request } = call;
    const reply = (text: string, tool_calls?: { call_id: string; name: string; arguments: string }[]) => ({ ok: true as const,
      data: { model: request.model, text, ...(tool_calls ? { tool_calls } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.response_format) return reply(request.response_format.name === 'claim_ops' ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : '{}');
    const { OWNER_NOTE_PASS } = await import('../src/memory/owner-note');
    if (JSON.stringify(request.system ?? '').includes(JSON.stringify(OWNER_NOTE_PASS).slice(1, 60))) return reply('');
    model.calls.push({ call, at: Date.now() });
    const last = String(request.messages.at(-1)?.content ?? '');
    if (last.includes(RUN_MARK)) return request.tool_turns?.length ? reply('') : reply('', [{ call_id: `end-${model.calls.length}`, name: 'end_run', arguments: JSON.stringify(nothingToSend()) }]);
    return reply(`Noted: ${last.slice(0, 40)}`);
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');
type Owner = InstanceType<typeof OwnerDO>;

const OWNER_ID = '3a9c7e51-2b4d-4f86-9e13-5c7a0b2d8f64';
const NOW = Date.parse('2031-04-09T07:00:00Z');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
// The deployed staging worker's switches that shape what a chat turn and a run send (wrangler.jsonc env.staging).
const STAGING = { WALDO_MODEL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'synthetic-fixture', WALDO_JOB_OUTCOME_ROWS: '1', MEMORY_FILES: '1', UNDOABLE_INWARD: '1', WALDO_STRONG_ROLES: '1', WALDO_TOOL_LOADER: 'harness',
  WALDO_ONE_TIMELINE: '1', PROACTIVE_BOTH_DEFAULT: '1', WAKE_MODEL_LOOK: 'plans', WALDO_COMPACTION: 'on', WALDO_HISTORY_BUDGET_TOKENS: '120000' };

beforeEach(() => {
  model.calls = [];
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
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// The exact body the Anthropic adapter sends for one gateway request on the cached route, effort and all.
const wireBody = async (call: LLMGatewayRequest): Promise<Record<string, unknown>> => {
  let body: Record<string, unknown> = {};
  const client = { messages: { create: async (sent: Record<string, unknown>) => { body = sent; return { id: 'msg_1', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never;
  const step = { provider: ANTHROPIC_PROVIDER, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, cache: 'anthropic_native' as const };
  await new AnthropicMessagesAdapter({ apiKey: 'test-key', client }).complete({ request: { ...call.request, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } });
  return body;
};
// Every block a body sends, in cache order and without its markers.
const blocks = (body: Record<string, unknown>): string[] => {
  const system = body.system as string | unknown[];
  return [...(body.tools as unknown[] ?? []), ...(typeof system === 'string' ? [{ type: 'text', text: system }] : system),
    ...(body.messages as Array<{ role: string; content: string | unknown[] }>).flatMap(message => typeof message.content === 'string' ? [{ role: message.role, type: 'text', text: message.content }] : message.content.map(block => ({ role: message.role, ...(block as object) })))]
    .map(block => { const { cache_control: _mark, ...bare } = block as { cache_control?: unknown }; return JSON.stringify(bare); });
};
const shared = (a: readonly string[], b: readonly string[]) => { let at = 0; while (at < a.length && at < b.length && a[at] === b[at]) at += 1; return at; };
const OUTPUT_TOKENS = 300;
const usd = (use: CacheUse) => modelCost({ model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, input: use.read + use.write5m + use.write1h + use.uncached, output: OUTPUT_TOKENS,
  cached: use.read, cache_write: use.write5m + use.write1h, cache_write_1h: use.write1h, web_searches: 0 })!.total;

const NAME = 'one-cached-head';
const SESSION = 'd'.repeat(64);
const saysInApp = async (owner: Owner, state: DurableObjectState, text: string) => {
  const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': NAME, 'x-waldo-app-session-hash': SESSION, 'content-type': 'application/json' },
    body: JSON.stringify({ client_message_id: `client-${crypto.randomUUID()}`, text }) }));
  expect(sent.status).toBe(202);
  const { message_id: id } = await sent.json() as { message_id: string };
  for (let tries = 0; tries < 500 && state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state !== 'completed'; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
  expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed');
};
const words = (lead: string, chars: number) => `${lead} ${'about the harbour walk, the board deck, the long run and the school pickup on Friday '.repeat(Math.ceil(chars / 85))}`.slice(0, chars);

type Step = Readonly<{ label: string; kind: 'chat' | 'run'; calls: number; read: number; write: number; uncached: number; usd: number; sharedBlocks?: number }>;

describe('one cached head for the owner\'s chat and the runs Waldo starts', { timeout: 180_000 }, () => {
  it('a run reads the chat\'s prefix and a chat turn reads what a run kept warm; each writes only its own tail', async () => {
    const steps: Step[] = [];
    let profileRewrite = 0, nowRewrite = 0, reminder: Step | undefined;
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(NAME)), async (instance, state) => {
      const poolAlarm = vi.spyOn(instance as Owner, 'alarm').mockResolvedValue(undefined);
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', NAME);
      state.storage.kv.put('app_subject', String(appSubjectFor(NAME)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      await state.storage.put('origin', 'https://fixture.invalid');
      const owner = new OwnerDO(state, { ...env, ...directory, ...STAGING, TELEGRAM_BOT_TOKEN: undefined, WALDO_OWNER_TELEGRAM_ID: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' } as never);
      const jobs = () => loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      let cache = promptCache();
      let fed = 0;
      // Every call so far goes through the cache in the order and at the moment it was made.
      const feed = async () => {
        const fresh = model.calls.slice(fed); fed = model.calls.length;
        const bodies = await Promise.all(fresh.map(({ call }) => wireBody(call)));
        return fresh.map(({ call, at }, index) => ({ call, body: bodies[index]!, use: cache.send(bodies[index]!, at) }));
      };
      const step = (label: string, kind: 'chat' | 'run', sent: Awaited<ReturnType<typeof feed>>, sharedBlocks?: number): Step => {
        const mine = sent.filter(({ call }) => String(call.request.messages.at(-1)?.content ?? '').includes(RUN_MARK) === (kind === 'run'));
        const sum = (field: keyof CacheUse) => mine.reduce((total, { use }) => total + use[field], 0);
        const use = { read: sum('read'), write5m: sum('write5m'), write1h: sum('write1h'), uncached: sum('uncached') };
        const row = { label, kind, calls: mine.length, read: use.read, write: use.write5m + use.write1h, uncached: use.uncached, usd: Number(mine.reduce((total, { use }) => total + usd(use), 0).toFixed(4)), ...(sharedBlocks === undefined ? {} : { sharedBlocks }) };
        steps.push(row);
        return row;
      };
      try {
        // About 100K tokens of the owner's own chain, written by their own turns a minute apart.
        for (let turn = 0; turn < 46; turn += 1) { vi.setSystemTime(NOW + turn * 60_000); await saysInApp(owner, state, words(`Note ${turn}:`, 8_400)); }
        const runAt = async (at: number, id: string) => {
          vi.setSystemTime(at);
          await jobs().arm({ id, kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Look in on the deck.', set_by: 'model' });
          for (let pass = 0; pass < 4 && jobs().get(id)?.status === 'armed'; pass += 1) { vi.setSystemTime(Date.now() + 1_000); await state.storage.deleteAlarm(); await OwnerDO.prototype.alarm.call(owner); }
          return feed();
        };
        // Earlier runs read the notes as new facts, as runs through the day would; the measured runs read only what came after.
        for (let warm = 0; warm < 3; warm += 1) await runAt(NOW + (46 + warm) * 60_000, `follow_up:cached-head:warm-${warm}`);
        await feed();

        // Every cache lapses (a fresh cache model: waiting out the hour would also let the chain compact, which rewrites any
        // cached history). Waldo's run comes first, as a Brief does, then the owner opens the chat.
        cache = promptCache();
        const start = NOW + 50 * 60_000;
        const runFirst = await runAt(start, 'follow_up:cached-head:1');
        step('run, every cache cold', 'run', runFirst);
        const runFirstBody = runFirst.find(({ call }) => String(call.request.messages.at(-1)?.content ?? '').includes(RUN_MARK))!.body;
        vi.setSystemTime(start + 5 * 60_000);
        await saysInApp(owner, state, 'The board deck moved to Thursday.');
        const chatA = await feed();
        step('chat after a run', 'chat', chatA, shared(blocks(runFirstBody), blocks(chatA.at(-1)!.body)));
        const run2 = await runAt(start + 10 * 60_000, 'follow_up:cached-head:2');
        const runBody = run2.find(({ call }) => String(call.request.messages.at(-1)?.content ?? '').includes(RUN_MARK))!.body;
        step('run after a chat', 'run', run2, shared(blocks(chatA.at(-1)!.body), blocks(runBody)));
        vi.setSystemTime(start + 15 * 60_000);
        await saysInApp(owner, state, 'And the dentist is Friday at 9.');
        step('chat after a run, both warm', 'chat', await feed());
        step('run after a chat, both warm', 'run', await runAt(start + 20 * 60_000, 'follow_up:cached-head:3'));

        // One profile revision between two chat turns: what the next turn writes again.
        vi.setSystemTime(start + 23 * 60_000);
        const files = memoryFiles(state.storage.sql);
        const profile = files.read('profile');
        expect(writeAsWaldo(files, { name: 'profile', read_revision: profile.revision, content: [...profile.lines.map(line => line.text), 'Prefers the deck reviewed the day before.'].join('\n'),
          reason: 'cache measure', run_id: null, at: Date.now(), budgetTokens: 10_000, outside: false })).toMatchObject({ ok: true });
        vi.setSystemTime(start + 25 * 60_000);
        await saysInApp(owner, state, 'Move the gym to 7 tomorrow.');
        profileRewrite = step('chat after a profile write', 'chat', await feed()).write;

        // What is on the owner's mind changes between two chat turns: it rides the newest message, after the history.
        vi.setSystemTime(start + 27 * 60_000);
        const now = files.read('owner/now.md');
        expect(writeAsWaldo(files, { name: 'owner/now.md', read_revision: now.revision, content: 'Board deck on Thursday; the dentist Friday.',
          reason: 'cache measure', run_id: null, at: Date.now(), budgetTokens: 10_000, outside: false })).toMatchObject({ ok: true });
        vi.setSystemTime(start + 29 * 60_000);
        await saysInApp(owner, state, 'What is left this week?');
        nowRewrite = step('chat after a now write', 'chat', await feed()).write;

        // A reminder the owner set fires two minutes after their turn: it is a run Waldo starts, so it reads the same head and
        // history the turn left warm and writes only its own message.
        await reminderBook(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), { timezone: 'UTC', now: () => new Date(Date.now()) }, () => 'cached-head')
          .set({ note: 'Send Sam the deck.', at: new Date(start + 31 * 60_000).toISOString().slice(0, 16), repeat: 'none' });
        vi.setSystemTime(start + 31 * 60_000 + 1_000);
        await state.storage.deleteAlarm(); await OwnerDO.prototype.alarm.call(owner);
        reminder = step('reminder after a chat', 'chat', await feed());

        console.log(`ONE_CACHED_HEAD ${JSON.stringify({ historyMessages: (runBody.messages as unknown[]).length, steps, profileRewrite, nowRewrite })}`);
      } finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); }
    });
    const [, chatA, run2, chatB, run3] = steps as [Step, Step, Step, Step, Step];
    // The owner's first turn after a run reads the run's prefix: tools, head, files and the history up to the run's own message.
    expect(chatA.read).toBeGreaterThan(90_000);
    expect(chatA.write).toBeLessThan(10_000);
    // A run after the owner's turn reads the whole prefix the turn wrote, then writes the turn's last exchange (as stored) and
    // its own message.
    expect(run2.read).toBeGreaterThan(90_000);
    expect(run2.write).toBeLessThan(20_000);
    expect(chatB.read).toBeGreaterThan(90_000);
    expect(run3.read).toBeGreaterThan(90_000);
    // A card change between two turns rides the newest message; the top and the history after it are read back, not rewritten.
    expect(profileRewrite).toBeLessThan(10_000);
    expect(nowRewrite).toBeLessThan(10_000);
    expect(reminder?.calls).toBeGreaterThan(0);
    expect(reminder!.read).toBeGreaterThan(90_000);
    expect(reminder!.write).toBeLessThan(20_000);
  });
});
