import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { appHistoryResultV1Schema } from '../../contracts/src/app/core';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { memoryFiles } from '../src/memory/memory-files';
import { ensureSchema } from '../src/tracer/schema';

// No code chooses what an owner turn sees of memory: on staging's switches the turn carries the owner's memory files and the
// skill index, and an older claim the files do not hold reaches the model only when the model asks memory for it. Synthetic
// fixtures only.
const OWNER_ID = '6c2f8a1e-3b7d-4f90-a5e2-9d1c7b4e8f03';
const BASE = 'https://directory.fixture.invalid';
const HASH = 'd'.repeat(64);
const DENTIST = 'Dr Rao does the teeth cleaning, at the clinic on 4th Cross';
const STAGING = { MEMORY_FILES: '1', WALDO_JOB_OUTCOME_ROWS: '1', UNDOABLE_INWARD: '1', WALDO_STRONG_ROLES: '1', WALDO_TOOL_LOADER: 'harness' };

const model = vi.hoisted(() => ({ requests: [] as LLMGatewayRequest['request'][] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    model.requests.push(request.request);
    const format = request.request.response_format?.name;
    const answer = (text: string) => ({ ok: true as const, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (format === 'task_source_scope') return answer('{"decision":"retain","sources":[]}');
    if (format !== undefined) return answer('{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    // The model asks memory once, then answers from what memory returned.
    const read = JSON.stringify(request.request.tool_turns ?? []);
    if (!read.includes('read_memory')) return { ok: true as const, data: { model: request.request.model, text: '', tool_calls: [{ call_id: 'read-1', name: 'read_memory', arguments: JSON.stringify({ query: 'dentist teeth cleaning' }) }], input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
    return answer(read.includes('Dr Rao') ? 'Your cleaning is with Dr Rao, at the clinic on 4th Cross.' : 'I could not find it.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => {
    args[11] = gateway;
    return original.createTelegramResponder(...args);
  } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

afterEach(() => { vi.unstubAllGlobals(); model.requests = []; });

const directory = () => vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const raw = init?.body ? String(init.body) : '';
  const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
  const args = raw ? JSON.parse(raw) as Record<string, string> : {};
  if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: args.p_do_name, session_hash: args.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
  if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: args.p_do_name, state_version: 1, admission_revision: '5' });
  if (fn === 'assert_channel_presence') return Response.json(true);
  if (fn === 'health_context_read') return Response.json(null);
  return new Response('unexpected', { status: 500 });
});

it('an older claim the memory files do not hold reaches the model through its own read_memory call, with nothing preloaded', async () => {
  directory();
  const name = 'recall-not-preloaded';
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    const sql = state.storage.sql;
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    await state.storage.put('origin', 'https://fixture.invalid');
    const memory = claimStore(sql, work => state.storage.transactionSync(work));
    memory.add({ kind: 'fact', text: 'Gym locker has a blue door', evidence: 'gym', source: 'stated', origin: 'owner', source_ref: 'owner, tg-1' }, '2026-10-26T08:00:00Z');
    memoryFiles(sql).insert({ name: 'profile', read_revision: 0, lines: [{ text: 'Gym locker has a blue door', by: 'owner', outside: false }], written_by: 'waldo', reason: 'seeded', run_id: null, at: Date.parse('2026-10-27T08:00:00Z') });
    // Learned after the files were written: no file holds it.
    memory.add({ kind: 'fact', text: DENTIST, evidence: 'teeth', source: 'stated', origin: 'owner', source_ref: 'owner, tg-2' }, '2026-10-28T08:00:00Z');
    const owner = new OwnerDO(state, { ...env, ...STAGING, SUPABASE_PROJECT_URL: BASE, SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret', TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    const headers = { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': HASH, 'content-type': 'application/json' };
    const sent = await owner.fetch(new Request('https://owner.invalid/app/v1/chat/main/messages', { method: 'POST', headers, body: JSON.stringify({ client_message_id: 'client-dentist', text: 'Who does my teeth cleaning?' }) }));
    expect(sent.status, await sent.clone().text()).toBe(202);
    const { message_id: id } = await sent.json() as { message_id: string };
    await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });

    const replies = model.requests.filter(request => request.response_format === undefined);
    const first = JSON.stringify(replies[0]);
    expect(first, 'the memory files reach the turn').toContain('Gym locker has a blue door');
    expect(first, 'the skill index reaches the turn').toContain('Your own skills');
    expect(first, 'no code preloads the older claim').not.toContain('Dr Rao');
    expect(first, 'no empty recall section tells the model memory did not run').not.toContain('<memory-context>');
    const read = replies.find(request => JSON.stringify(request.tool_turns ?? []).includes('read_memory'));
    expect(JSON.stringify(read?.tool_turns ?? []), 'read_memory returned the older claim').toContain(DENTIST);
    const page = appHistoryResultV1Schema.parse(await (await owner.fetch(new Request('https://owner.invalid/app/v1/chat/main', { headers }))).json());
    expect(page.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['Your cleaning is with Dr Rao, at the clinic on 4th Cross.']);
  });
});
