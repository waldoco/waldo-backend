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
import { loopBook } from '../src/channels/loops';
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
  seedLoop(state.storage.sql);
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
// A follow-up Waldo sets for itself needs no card, flagged or not. Closing a loop the owner took on, before its time, on the
// word of a mail the run flagged does: that is the card here.
const TRACKED = 'Chase the deck review with Sam';
const seedLoop = (sql: SqlStorage) => loopBook(sql, { newId: () => 'seed', now: Date.now }).open({ title: TRACKED, due: `${DAY}T16:00` });
const ask: Call = { name: 'propose_action', arguments: JSON.stringify({ tool: 'close_loop', args: { id: 'oseed', outcome: 'done' }, reasoning: 'The mail says Sam has reviewed the deck.' }) };

describe('a run that raises a card', () => {
  it('does the part that needs no card before anyone decides, ends saying what waits, and the card names its run and call', async () => {
    const result = await run('card-carries-on', [flag, ask, reminder, end({ outcome: 'ask_owner', reason: 'the review follow-up waits on its card', message: 'I set a reminder for 11:30. Closing the review with Sam waits on your card.' })]);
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

// The owner's decision resumes the run that raised the card: the next loop run starts from that run's own tool turns, the
// card's call answered with what the owner decided and what it did, and finishes the work. Nothing the run already did runs
// again. Synthetic owner, words and keys only.
describe('a run whose card the owner decides', () => {
  type Sent = { request: { tools?: { name: string }[]; tool_turns?: { call: { name: string; call_id: string }; output: string }[]; messages: { content: unknown }[] } };
  const resumes = (name: string, decision: 'a' | 's', second: readonly Call[]) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
    await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
    seedLoop(state.storage.sql);
    const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, UNDOABLE_INWARD: '1' });
    try {
      await state.storage.deleteAlarm();
      await skipBaselines(state);
      model.script = [flag, ask, reminder, end({ outcome: 'ask_owner', reason: 'the review follow-up waits on its card', message: 'I set a reminder for 11:30. Closing the review with Sam waits on your card.' })];
      await owner.alarm();
      const card = state.storage.sql.exec<{ id: string; origin_run_ref: string; origin_call: string }>("SELECT id, origin_run_ref, origin_call FROM ledger WHERE kind = 'tainted_action'").one();
      const firstRequests = model.requests.length;
      model.script = [...second];
      const desk = (owner as unknown as { setup(channel: string): { desk: { decide(id: string, action: 'a' | 's', trace: string, via: { surface: string }): Promise<unknown> } } }).setup('app').desk;
      await desk.decide(card.id, decision, 'app:approval', { surface: 'app' });
      for (let pass = 0; pass < 4; pass += 1) { vi.setSystemTime(Date.now() + 5 * 60_000); await owner.alarm(); }
      const runs = model.requests.slice(firstRequests).map(text => JSON.parse(text) as Sent).filter(sent => JSON.stringify(sent.request.messages).includes('This run:'));
      return {
        card, runs, left: model.script.length,
        loops: state.storage.sql.exec<{ title: string }>("SELECT title FROM loops WHERE status = 'open'").toArray().map(row => row.title),
        reminders: state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM reminder_notes').one().n,
        kept: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM turn_tool_rounds WHERE entry_id LIKE 'loop_checkpoint:%'").one().n,
        outcomes: state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop' ORDER BY rowid").toArray().map(row => row.note),
      };
    } finally { await state.storage.deleteAlarm(); }
  });

  it('approved: the next run carries on from the raising run\'s turns, with the card\'s call answered by what it did, and finishes', async () => {
    const result = await resumes('card-resumes-approved', 'a', [end({ outcome: 'send', reason: 'the review chase is closed', message: 'Done: the review with Sam is closed, and your 11:30 reminder is set.' })]);
    expect(result.left).toBe(0);
    expect(result.loops).toEqual([]);
    expect(result.reminders).toBe(1);
    const resumed = result.runs.at(0)!.request;
    const turns = resumed.tool_turns ?? [];
    expect(turns.map(turn => turn.call.name)).toEqual(['flag_stranger_content', 'propose_action', 'set_reminder']);
    const answered = turns.find(turn => turn.call.call_id === result.card.origin_call)!;
    expect(answered.call.name).toBe('propose_action');
    expect(answered.output).toMatch(/approved/i);
    expect(JSON.stringify(resumed.messages)).toContain('You are carrying on an earlier run of yours');
    // Carried on once: the checkpoint is gone, and no second run carried it on again.
    expect(result.kept).toBe(0);
    expect(result.runs.filter(sent => (sent.request.tool_turns ?? []).some(turn => turn.call.call_id === result.card.origin_call))).toHaveLength(1);
    expect(result.outcomes.at(-1)).toBe('speak');
  });

  it('skipped: the next run carries on from the raising run\'s turns, told the owner said no, and nothing of the card runs', async () => {
    const result = await resumes('card-resumes-skipped', 's', [end({ outcome: 'send', reason: 'the owner skipped it', message: 'Okay, I will keep chasing the review with Sam. Your 11:30 reminder is set.' })]);
    expect(result.left).toBe(0);
    expect(result.loops).toEqual([TRACKED]);
    const turns = result.runs.at(0)!.request.tool_turns ?? [];
    expect(turns.map(turn => turn.call.name)).toEqual(['flag_stranger_content', 'propose_action', 'set_reminder']);
    expect(turns.find(turn => turn.call.call_id === result.card.origin_call)!.output).toMatch(/skipped|said no/i);
  });

  it('the carried-on run keeps the flag of the run it carries on: its outside look-up is refused', async () => {
    const search: Call = { name: 'web_search', arguments: JSON.stringify({ query: 'deck review sam' }) };
    const result = await resumes('card-resumes-flag', 'a', [search, end({ outcome: 'send', reason: 'done', message: 'Done.' })]);
    const searched = result.runs.flatMap(sent => (sent.request.tool_turns ?? []).filter(turn => turn.call.name === 'web_search').map(turn => turn.output));
    expect(searched.length).toBeGreaterThan(0);
    expect(searched.join(' | ')).toContain('egress_denied');
  });
});
