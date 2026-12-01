import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import type { LLMGatewayRequest } from '../src/llm/provider';

// The onboarding summary the app asks for once setup is answered: one structured owner job over the setup answers, whose
// questions the owner answers or defers in the app.
const model = vi.hoisted(() => ({ welcome: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete({ request }: LLMGatewayRequest) {
    const body = JSON.stringify(request);
    if (body.includes('onboarding_summary')) { model.welcome.push(body); return { ok: true as const, data: { model: request.model, text: JSON.stringify({ summary: 'You go by Asha and keep long stretches for focused work.', questions: [{ text: 'When do you usually train?' }, { text: 'Who do you plan your week with?' }] }), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } }; }
    const text = body.includes('"name":"promotion"') ? '{"constellations":[],"links":[],"promoted":[]}'
      : '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}';
    return { ok: true as const, data: { model: request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '6c1f0d0e-2b7a-4c43-9a51-0d8f5e3b2a77';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };

beforeEach(() => {
  model.welcome = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'health_context_read') return Response.json(null);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('the onboarding summary is written by one traced owner job over the answers, and its questions are answered or deferred', async () => {
  const name = `welcome-owner-summary-${crypto.randomUUID()}`;
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql);
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    const post = (path: string, body: unknown) => owner.fetch(new Request(`https://telegram-owner${path}`, { method: 'POST',
      headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'c'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    try {
      expect((await post('/app/v1/onboarding/answers', { request_id: 'summary-answers-1', name: 'Asha', day: { shape: 'focus', own_words: '' } })).status).toBe(200);
      const written = await post('/app/v1/onboarding/summary', { request_id: 'summary-owner-0001' });
      expect(written.status).toBe(200);
      const { summary } = await written.json() as { summary: { summary: string; questions: { id: string; text: string }[] } };
      expect(summary.summary).toBe('You go by Asha and keep long stretches for focused work.');
      const asked = model.welcome.find((body) => body.includes('onboarding_summary'))!;
      expect(asked).toContain('Wants to be called Asha');
      expect(asked).toContain('Needs long stretches of focus at work');
      const roots = state.storage.sql.exec<{ trace: string; ok: number }>("SELECT trace, ok FROM trace_log WHERE hop = 'machine_turn' AND trace LIKE 'onboarding-summary:%'").toArray();
      expect(roots).toEqual([expect.objectContaining({ ok: 1 })]);
      const [train, plan] = summary.questions;
      expect((await post('/app/v1/onboarding/summary/questions', { request_id: 'summary-owner-q1', question_id: train!.id, action: 'answer', text: 'Before work, three days a week.' })).status).toBe(200);
      expect((await post('/app/v1/onboarding/summary/questions', { request_id: 'summary-owner-q2', question_id: plan!.id, action: 'defer' })).status).toBe(200);
      const answered = state.storage.sql.exec<{ id: number; text: string }>("SELECT id, text FROM claims WHERE status = 'active'").toArray().find((claim) => claim.text === 'Answered a question at setup: "Before work, three days a week."');
      expect(answered).toBeDefined();
      expect(state.storage.sql.exec<{ title: string }>("SELECT title FROM loops WHERE status = 'open'").toArray().map((row) => row.title)).toEqual(['Ask the owner when it fits, Waldo\'s question from setup (not the owner\'s words): "Who do you plan your week with?"']);
    } finally { quiet.mockRestore(); await state.storage.deleteAlarm(); }
  });
});
