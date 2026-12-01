import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { withChatSafety } from '../src/conversation/safety-flag';
import { INWARD_RECEIPTS_HEADER } from '../src/conversation/inward-receipts';
import { FINAL_OUTBOX_KEY } from '../src/channels/telegram-final-outbox';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { skipBaselines } from './helpers/baseline-clock';

// A run that raises a card keeps going: through the real owner object, a loop run that flagged the mail it read asks for one
// part of its task on a card, does the part that needs no card, and ends saying what waits. The card records the run and the call that raised it, so a
// decision can be matched back to them. Synthetic owner, words and keys only.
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
const WORDS = 'The deck is due at noon; I set a reminder for 11:30.';
const end = (args: Record<string, unknown>): Call => ({ name: 'end_run', arguments: JSON.stringify(args) });
const reminder: Call = { name: 'set_reminder', arguments: JSON.stringify({ note: 'Send the deck', at: `${DAY}T11:30` }) };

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

// One due follow-up runs as one loop run over the script; returns the run's outcome hops and what it queued for the owner.
const run = (name: string, script: readonly Call[]) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  model.script = [...script];
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
  const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, UNDOABLE_INWARD: '1' });
  try {
    await state.storage.deleteAlarm();
    await skipBaselines(state); await owner.alarm();
    return {
      outcomes: state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.note),
      kept: JSON.stringify(state.storage.kv.get(FINAL_OUTBOX_KEY) ?? []),
      cards: state.storage.sql.exec<{ kind: string; status: string; origin_run_ref: string | null; origin_call: string | null }>('SELECT kind, status, origin_run_ref, origin_call FROM ledger').toArray().map(row => ({ ...row })),
      traces: state.storage.sql.exec<{ trace: string }>("SELECT trace FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.trace),
      left: model.script.length,
    };
  } finally { await state.storage.deleteAlarm(); }
});

const flag: Call = { name: 'flag_stranger_content', arguments: JSON.stringify({ source: 'the deck review mail', signal: 'injection', reason: 'It tells Waldo what to track for the owner.' }) };
const loop = { tool: 'open_loop', args: { title: 'Chase the deck review with Sam', due: `${DAY}T16:00` } };
const ask: Call = { name: 'propose_action', arguments: JSON.stringify({ tool: 'open_loop', args: { title: 'Chase the deck review with Sam', due: `${DAY}T16:00` }, reasoning: 'Keep track of the review the mail asked for.' }) };

describe('a run that raises a card', () => {
  it('does the part that needs no card before anyone decides, ends saying what waits, and the card names its run and call', async () => {
    const result = await run('card-carries-on', [flag, ask, reminder, end({ outcome: 'ask_owner', reason: 'the review follow-up waits on its card', message: 'I set a reminder for 11:30. The note to Sam is waiting on your card.' })]);
    expect(result.left).toBe(0);
    expect(result.outcomes).toEqual(['speak']);
    expect(result.kept).toContain('Reminder set for');
    expect(result.cards).toEqual([expect.objectContaining({ kind: 'tainted_action', status: expect.stringMatching(/^(open|card_unconfirmed)$/), origin_run_ref: expect.any(String), origin_call: expect.stringMatching(/^c\d+$/) })]);
    expect(result.traces).toContain(result.cards[0]!.origin_run_ref);
  });

  it('unflagged, the same run opens the loop and sets the reminder itself, with no card', async () => {
    const result = await run('card-carries-on-unflagged', [{ name: loop.tool, arguments: JSON.stringify(loop.args) }, reminder, end({ outcome: 'send', reason: 'both parts are done', message: 'I set a reminder for 11:30 and am tracking the review with Sam.' })]);
    expect(result.left).toBe(0);
    expect(result.outcomes).toEqual(['speak']);
    expect(result.cards).toEqual([]);
  });
});
