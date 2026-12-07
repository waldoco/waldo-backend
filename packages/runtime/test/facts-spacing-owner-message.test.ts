// An owner message is never spaced: the facts spacing holds only facts from the world, so the owner's own message, arriving
// while mail waits out the spacing after a run, is answered at once. The model is scripted, so this proves when the turn
// runs, not what a live model says.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LLMRequest } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { DEFAULT_FACTS_SPACING_MINUTES, loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';

const model = vi.hoisted(() => ({ requests: [] as LLMRequest[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete({ request }: LLMGatewayRequest) {
    const done = (text: string) => ({ ok: true as const, data: { model: request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.response_format) return done(request.response_format.name === 'task_source_scope' ? '{"decision":"retain","sources":[]}' : '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    if (request.tools?.length) model.requests.push(request);
    return done('Noted.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');
const { inboundEmailFact } = await import('../src/ingress/email');

const OWNER_ID = '6c1e9a47-2b8d-4f30-9e15-a4d7c3b2f816';
const NOW = Date.parse('2030-11-04T09:00:00Z');

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); model.requests = []; });

describe('facts spacing and the owner', () => {
  it('an owner message that arrives while mail waits out the spacing is answered at once, and the mail still has its run', async () => {
    const name = 'spacing-owner-message';
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
      const args = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
      if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: args.p_do_name, session_hash: args.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
      if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: args.p_do_name, state_version: 1, admission_revision: '5' });
      if (fn === 'assert_channel_presence') return Response.json(true);
      if (fn === 'health_context_read') return Response.json(null);
      return new Response('unexpected', { status: 500 });
    });
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      await state.storage.put('origin', 'https://fixture.invalid');
      const owner = new OwnerDO(state, { ...env, SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret',
        OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      const factsDue = () => state.storage.sql.exec<{ due_at: number }>("SELECT s.due_at FROM loop_timer_notes n JOIN schedule s ON s.id = n.id WHERE n.kind = 'facts' AND n.status = 'armed'").toArray().map(row => row.due_at);
      try {
        jobs.ran(NOW - 60_000);
        expect(await owner.appendFacts([inboundEmailFact({ handle: 'waldo', rowId: 'mail-in-spacing', from: 'sam@example.com', admittedAt: NOW })])).toBe(1);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(factsDue()).toEqual([NOW - 60_000 + DEFAULT_FACTS_SPACING_MINUTES * 60_000]);

        const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' },
          body: JSON.stringify({ client_message_id: `client-${name}`, text: 'Anything I should answer before lunch?' }) }));
        expect(sent.status).toBe(202);
        const { message_id: message } = await sent.json() as { message_id: string };
        await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
        expect(Date.now() - NOW).toBeLessThan(60_000);
        expect(model.requests.length).toBeGreaterThan(0);
        expect(factsDue()).toEqual([NOW - 60_000 + DEFAULT_FACTS_SPACING_MINUTES * 60_000]);
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
