// The memory layout of 19 December through the real owner object and loop: the card and the index at the top of every
// request, the full files read on demand, and a card change shown after the owner's words while the top stays the same
// bytes. The model is scripted: this proves what reaches it and what it can do, not how a real model judges.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { memoryFiles, writeAsWaldo } from '../src/memory/memory-files';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { nothingToSend } from './helpers/run-end';
import { USE_TOOL } from '../src/tools/loader';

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
    // Asked about running downhill, the scripted model reads the health file the index points at before it answers.
    if (last.includes('downhill') && !request.tool_turns?.length) return reply('', [{ call_id: 'read-health', name: USE_TOOL, arguments: JSON.stringify({ name: 'memory_files', arguments: { command: 'view', path: 'health' } }) }]);
    if (last.includes('downhill')) return reply(JSON.stringify(request.tool_turns!.at(-1)!.output).includes('downhill') ? 'Not this week: the knee says flat routes.' : 'I could not find that.');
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
const NAME = 'memory-card-scenario';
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


describe('the card, the index and what changed, through the owner object and the loop', { timeout: 120_000 }, () => {
  it('Waldo reads a file the card does not hold before it answers, and a card change rides the next message while the top stays the same bytes', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(NAME)), async (instance, state) => {
      const poolAlarm = vi.spyOn(instance as Owner, 'alarm').mockResolvedValue(undefined);
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', NAME);
      state.storage.kv.put('app_subject', String(appSubjectFor(NAME)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      await state.storage.put('origin', 'https://fixture.invalid');
      const owner = new OwnerDO(state, { ...env, ...directory, ...STAGING, TELEGRAM_BOT_TOKEN: undefined, WALDO_OWNER_TELEGRAM_ID: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' } as never);
      const files = memoryFiles(state.storage.sql);
      const write = (name: string, content: string) => expect(writeAsWaldo(files, { name, read_revision: files.read(name).revision, content, reason: 'scenario', run_id: null, at: Date.now(), budgetTokens: 2_000, outside: false })).toMatchObject({ ok: true });
      try {
        write('profile', 'Name: Ada. Founder; mornings are for deep work.\nPrefers plans as a short list.');
        write('health', 'Knee surgery in 2029: no running downhill until the physio clears it.');
        await saysInApp(owner, state, 'Hello, I am back.');
        vi.setSystemTime(NOW + 60_000);
        await saysInApp(owner, state, 'Can I do the downhill route on Saturday?');
        const asked = model.calls.filter(({ call }) => String(call.request.messages.at(-1)?.content ?? '').includes('downhill'));
        // The card is at the top; the health file is not, only the index line that says when to read it.
        expect(asked[0]!.call.request.system).toContain('Prefers plans as a short list.');
        expect(asked[0]!.call.request.system).toContain('- health: the full health file');
        expect(asked[0]!.call.request.system).not.toContain('Knee surgery');
        // Trace: the model read the file first, then answered from it.
        const tools = state.storage.sql.exec<{ hop: string; ok: number }>("SELECT hop, ok FROM trace_log WHERE hop LIKE 'tool_%' AND hop != 'tool_eligibility' ORDER BY rowid").toArray();
        expect(tools.map(row => [row.hop, row.ok])).toEqual([['tool_memory_files', 1]]);
        expect(asked.at(-1)!.call.request.tool_turns?.at(-1)?.output).toContain('Knee surgery');

        // The card changes between two turns: the top is the same bytes, and the change rides the newest message after the
        // owner's words, where the model reads it before it acts.
        const before = model.calls.at(-1)!.call.request.system;
        write('profile', 'Name: Ada. Founder; mornings are for deep work.\nPrefers plans as one line.');
        vi.setSystemTime(NOW + 120_000);
        await saysInApp(owner, state, 'Plan my Saturday.');
        const after = model.calls.at(-1)!.call.request;
        expect(after.system).toBe(before);
        const newest = String(after.messages.at(-1)!.content);
        expect(newest.indexOf('Plan my Saturday.')).toBeGreaterThanOrEqual(0);
        expect(newest.indexOf('+ Prefers plans as one line.')).toBeGreaterThan(newest.indexOf('Plan my Saturday.'));
        expect(newest).toContain('- Prefers plans as a short list.');
      } finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); }
    });
  });
});
