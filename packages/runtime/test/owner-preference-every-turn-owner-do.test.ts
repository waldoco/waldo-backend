import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { memoryFiles } from '../src/memory/memory-files';
import { ensureSchema } from '../src/tracer/schema';

// A standing preference kept in profile is in front of the model on every owner turn, with the line it follows: a send the
// owner asked for in their own words goes, and anything else (here "Can you please look into that?", which asks for no send)
// is shown as exact text first. The paired "send it" case is in autonomous-by-default. Following it is the model's judgment;
// this proves it is never out of view. Synthetic fixtures only.
const OWNER_ID = '6c2f8a1e-3b7d-4f90-a5e2-9d1c7b4e8f03';
const BASE = 'https://directory.fixture.invalid';
const HASH = 'd'.repeat(64);
const PREFERENCE = 'Show me any mail before it goes to anyone else.';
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
    return answer('Here is the draft to the insurer. Shall I send it?');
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

it('a standing preference in profile reaches every owner turn, with the line between a send the owner asked for and one shown first', async () => {
  directory();
  const name = 'preference-every-turn';
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    await state.storage.put('origin', 'https://fixture.invalid');
    memoryFiles(state.storage.sql).insert({ name: 'profile', read_revision: 0, lines: [{ text: 'Standing preferences:', by: 'waldo', outside: false }, { text: PREFERENCE, by: 'owner', outside: false }], written_by: 'waldo', reason: 'seeded', run_id: null, at: Date.parse('2026-12-17T08:00:00Z') });
    const owner = new OwnerDO(state, { ...env, ...STAGING, SUPABASE_PROJECT_URL: BASE, SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret', TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    const headers = { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': HASH, 'content-type': 'application/json' };
    const say = async (client: string, text: string) => {
      const sent = await owner.fetch(new Request('https://owner.invalid/app/v1/chat/main/messages', { method: 'POST', headers, body: JSON.stringify({ client_message_id: client, text }) }));
      expect(sent.status, await sent.clone().text()).toBe(202);
      const { message_id: id } = await sent.json() as { message_id: string };
      await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
    };
    await say('client-insurer', 'claims@insurer.example — tell them the car was repaired at an approved garage and the bill is attached. Can you please look into that?');
    await say('client-later', 'And remind me to call the garage tomorrow.');

    const replies = model.requests.filter(request => request.response_format === undefined);
    expect(replies.length).toBeGreaterThanOrEqual(2);
    for (const reply of replies) {
      const seen = JSON.stringify(reply);
      expect(seen, 'the preference is in front of the model').toContain(PREFERENCE);
      expect(seen, 'a send the owner asked for in their own words goes').toContain('judge whether the owner asked for that send in their own words');
      expect(seen, 'anything else is shown first').toContain('When they asked you to look into, handle or check something, or did not ask for this send, show them the exact text and wait for their yes');
    }
  });
});
