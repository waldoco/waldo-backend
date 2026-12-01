import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { FINAL_OUTBOX_KEY } from '../src/channels/telegram-final-outbox';
import { claimStore } from '../src/memory/claims';
import { loopBook } from '../src/channels/loops';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// A message a loop run wrote is not something Waldo said until it reaches the owner: one the dosing fence dropped never enters
// the conversation a later run reads, and one delivered enters as the delivery's own row and the told-today record, never as
// the run's draft. Through the real owner object; synthetic owner and words only.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    model.requests.push(sent);
    const reply = (text: string, call?: Call) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    // The script advances only on a loop run's call that offers its next tool.
    const next = sent.includes('This run:') && model.script[0] && request.request.tools?.some(tool => tool.name === model.script[0]!.name) ? model.script.shift() : undefined;
    return next ? reply('', next) : reply('Done.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '3e9a1c55-7b2d-4f60-8c14-2a6f0d9e7b31';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T09:00:00Z`);
const WORDS = 'Take 400 mg of ibuprofen before the deck review.';
const end = (args: Record<string, unknown>): Call => ({ name: 'end_run', arguments: JSON.stringify(args) });

beforeEach(() => {
  model.script = []; model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// Two loop runs in one owner object: the first decides to send `words`, its outbox gets a pass, and the second reads the
// owner's conversation. Returns the first run's outcome, the second run's model requests and the owner chain's stored rows.
const twoRuns = (name: string, words = WORDS) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  const loops = loopBook(state.storage.sql, { newId: () => crypto.randomUUID(), now: Date.now });
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
  const outcomes = () => state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.note);
  try {
    await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:first:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check on the deck review.', set_by: 'model' });
    model.script = [end({ outcome: 'send', reason: 'the review is soon', message: words })];
    await state.storage.deleteAlarm(); await owner.alarm();
    const first = outcomes();
    vi.setSystemTime(NOW + 1_000); await state.storage.deleteAlarm(); await owner.alarm();
    await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:second:0', kind: 'follow_up', due_at: NOW + 500, note: 'Look at what is new.', set_by: 'model' });
    model.requests = []; model.script = [end({ outcome: 'silent', reason: 'nothing new' })];
    await state.storage.deleteAlarm(); await owner.alarm();
    const rows = [...(await state.storage.list<{ modelPayload?: string; modelProjection?: { mode: string } }>({ prefix: 'canonical-owner-v1:' })).values()];
    return { first, requests: [...model.requests], kept: JSON.stringify(state.storage.kv.get(FINAL_OUTBOX_KEY) ?? []), shown: rows.filter(row => row.modelProjection?.mode === 'include').map(row => row.modelPayload) };
  } finally { await state.storage.deleteAlarm(); }
});

const SENT = 'The deck review moved to three.';
const asWaldo = (words: string) => new RegExp(`"role":"assistant"[^}]*${words.replaceAll('.', '\\.')}`);
describe('a message a run never delivered', () => {
  it('dropped by the dosing fence, it is neither sent nor read back by a later run as something Waldo said', async () => {
    const result = await twoRuns('undelivered-fenced');
    expect(result.first).toEqual(['fenced']);
    expect(result.kept).not.toContain(WORDS);
    const read = result.requests.filter(request => request.includes('This run:'));
    expect(read.length).toBeGreaterThan(0);
    // The words reach the next run only inside the fact that they were not sent.
    for (const request of read) {
      expect(request).toContain('Your message was not sent.');
      expect(request.replace(/Your message was not sent\..*?You had written: [^\\]*/g, '')).not.toContain(WORDS);
    }
    expect(result.shown).not.toContain(WORDS);
  });

  it("delivered, it is in the owner chain and the told-today record, never the run's own draft", async () => {
    const result = await twoRuns('undelivered-sent', SENT);
    expect(result.first).toEqual(['speak']);
    expect(result.kept).toContain('"status":"delivered"');
    expect(result.shown).toContain(SENT);
    const read = result.requests.filter(request => request.includes('This run:'));
    expect(read.length).toBeGreaterThan(0);
    for (const request of read) { expect(request).toContain(`said on app: ${SENT}`); expect(request).not.toMatch(asWaldo(SENT)); }
  });
});
