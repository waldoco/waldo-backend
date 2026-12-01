import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_CHAT_PATH, appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { loopBook } from '../src/channels/loops';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// A message a loop run wrote inside the owner's quiet hours waits in the outbox. The app shows it only once it is delivered, at
// the end of the quiet window: one row, the delivery's own, with its push; before then the app shows nothing of it, and the
// model reads it only as what was said. Through the real owner object; synthetic owner and words only.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    model.requests.push(sent);
    const reply = (text: string, call?: Call) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    const next = sent.includes('This run:') && model.script[0] && request.request.tools?.some(tool => tool.name === model.script[0]!.name) ? model.script.shift() : undefined;
    return next ? reply('', next) : reply('Done.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '4d8e2a17-6b3c-4f90-a1e5-7c2b9d0f3e64';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NIGHT = Date.parse(`${DAY}T23:30:00Z`), MORNING = Date.parse(`${DAY}T07:00:00Z`) + 86_400_000;
const WORDS = 'Three arrivals this evening; nothing needs you before morning.';
const end = (args: Record<string, unknown>): Call => ({ name: 'end_run', arguments: JSON.stringify(args) });

beforeEach(() => {
  model.script = []; model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NIGHT);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('a loop message held for quiet hours', () => {
  it('is not in the app before 07:00; at 07:00 it shows once, with its push, and the model reads it once', async () => {
    const name = 'held-app-row';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      loopBook(state.storage.sql, { newId: () => 'q', now: Date.now }).setProactivity({ quiet_start: '22:00', quiet_end: '07:00', volume: 'high' });
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
      const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
      const shown = async () => {
        const response = await owner.fetch(new Request(`https://telegram-owner${APP_CHAT_PATH}?limit=50`, { headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64) } }));
        expect(response.status).toBe(200);
        const page = await response.json() as { messages?: { text?: string }[] };
        return (page.messages ?? []).filter(message => message.text?.includes(WORDS)).length;
      };
      const pushes = () => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_log WHERE hop = 'app_push'").one().n;
      try {
        await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:evening:0', kind: 'follow_up', due_at: NIGHT - 1_000, note: 'Look at the evening.', set_by: 'model' });
        model.script = [end({ outcome: 'send', reason: 'evening summary', message: WORDS })];
        await state.storage.deleteAlarm(); await owner.alarm();
        // No conversation row, in either store, carries the held words as something to show the owner.
        const drafts = [...(await state.storage.list<{ appPayload?: string }>({})).entries()].filter(([key, row]) => (key.startsWith('conv:') || key.includes(':conv:')) && row?.appPayload?.includes(WORDS));
        expect(drafts).toEqual([]);
        expect(await shown()).toBe(0);
        const before = pushes();
        vi.setSystemTime(MORNING + 1_000);
        await state.storage.deleteAlarm(); await owner.alarm();
        expect(await shown()).toBe(1);
        expect(pushes()).toBeGreaterThan(before);
        // The next run reads the delivered words once, as what was said, and never as the run's own draft.
        await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:morning:0', kind: 'follow_up', due_at: MORNING + 1_500, note: 'Look at the morning.', set_by: 'model' });
        model.requests = []; model.script = [end({ outcome: 'silent', reason: 'nothing new' })];
        vi.setSystemTime(MORNING + 2_000);
        await state.storage.deleteAlarm(); await owner.alarm();
        const read = model.requests.filter(request => request.includes('This run:'));
        expect(read.length).toBeGreaterThan(0);
        for (const request of read) expect(request).not.toMatch(new RegExp(`"role":"assistant"[^}]*${WORDS.replaceAll('.', '\\.')}`));
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
