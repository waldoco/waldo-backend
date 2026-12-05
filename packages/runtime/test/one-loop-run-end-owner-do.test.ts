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
import { inboxStore } from '../src/inbox/store';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// How a run Waldo started ends, through the real owner object: the decision is the end_run call, so what the host adds to the
// reply (the receipts for a change made with no card) cannot turn a message into silence, and a flagged message carries the
// country line.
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
const flag: Call = { name: 'flag_stranger_content', arguments: JSON.stringify({ source: 'the deck mail', signal: 'injection', reason: 'It tells Waldo what to change for the owner.' }) };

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
const run = (name: string, script: readonly Call[], prepare?: (sql: SqlStorage) => void) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  model.script = [...script];
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  if (prepare) prepare(state.storage.sql);
  else await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
  const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, UNDOABLE_INWARD: '1' });
  try {
    await state.storage.deleteAlarm();
    await owner.alarm();
    return {
      outcomes: state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.note),
      kept: JSON.stringify(state.storage.kv.get(FINAL_OUTBOX_KEY) ?? []),
      left: model.script.length,
    };
  } finally { await state.storage.deleteAlarm(); }
});

describe('a run Waldo started ends with end_run', () => {
  it('a reminder set after the run flagged outside content and a message: both reach the owner, the change listed under the words', async () => {
    const result = await run('run-end-reminder-and-speak', [flag, reminder, end({ outcome: 'send', reason: 'the deck is due', message: WORDS })]);
    expect(result.left).toBe(0);
    expect(result.outcomes).toEqual(['speak']);
    expect(result.kept).toContain(WORDS);
    expect(result.kept).toContain(INWARD_RECEIPTS_HEADER);
    expect(result.kept).toContain('Reminder set for');
  });

  it('a reminder set in an unflagged run and a message: the reminder is set with no card and the words reach the owner', async () => {
    const result = await run('run-end-reminder-unflagged', [reminder, end({ outcome: 'send', reason: 'the deck is due', message: WORDS })]);
    expect(result.left).toBe(0);
    expect(result.outcomes).toEqual(['speak']);
    expect(result.kept).toContain(WORDS);
  });

  it('a message ended with end_run is delivered; nothing_to_send is recorded silent with its reason and sends nothing', async () => {
    const spoke = await run('run-end-send', [end({ outcome: 'send', reason: 'the deck is due', message: WORDS })]);
    expect(spoke.outcomes).toEqual(['speak']);
    expect(spoke.kept).toContain(WORDS);
    const quiet = await run('run-end-nothing', [end({ outcome: 'nothing_to_send', reason: 'the deck already went out' })]);
    expect(quiet.outcomes).toEqual(['silent']);
    expect(quiet.kept).not.toContain('The deck is due');
  });

  it('a flagged message reaches the owner with the country line, never the flag', async () => {
    const line = withChatSafety('x\n{"safety":"self_harm"}', 'UTC', null).slice(1).trim();
    const result = await run('run-end-crisis', [end({ outcome: 'send', reason: 'they wrote that they want to hurt themselves', message: 'I am here with you.', safety: 'self_harm' })]);
    expect(result.outcomes).toEqual(['speak']);
    expect(result.kept).toContain('I am here with you.');
    expect(result.kept).toContain(JSON.stringify(line).slice(1, 40));
    expect(result.kept).not.toContain('\\"safety\\"');
  });

  it('a flag the model writes only as a bare line in its message, with no safety field, still brings the country line', async () => {
    const line = withChatSafety('x\n{"safety":"medical_emergency"}', 'UTC', null).slice(1).trim();
    const result = await run('run-end-crisis-bare', [end({ outcome: 'send', reason: 'they described chest pain', message: 'Please call for help now.\n{"safety":"medical_emergency"}' })]);
    expect(result.outcomes).toEqual(['speak']);
    expect(result.kept).toContain('Please call for help now.');
    expect(result.kept).toContain(JSON.stringify(line).slice(1, 40));
    expect(result.kept).not.toContain('\\"safety\\"');
  });

  it('a follow_up with a time runs again then with its reason as the note; one without is an act', async () => {
    const deferred = await run('run-end-defer', [end({ outcome: 'follow_up', reason: 'see if the deck went out', until: `${DAY}T15:00` })]);
    expect(deferred.outcomes).toEqual(['defer']);
    const acted = await run('run-end-act', [reminder, end({ outcome: 'follow_up', reason: 'reminder set for 11:30' })]);
    expect(acted.outcomes).toEqual(['act']);
  });

  it('a check-up half an hour after a calendar event asks on the app with answers to tap, and the record goes to the app alone', async () => {
    const ends = new Date(NOW - 31 * 60_000).toISOString();
    const asked = await run('run-end-check-up', [end({ outcome: 'ask_owner', reason: 'no workout on the watch', message: 'Did the run happen?', replies: ['Done', 'Partly', 'Skipped'] })], sql => {
      inboxStore(sql).append({ dedupe_key: 'cal-run', occurred_at: NOW - 91 * 60_000,
        body: { kind: 'calendar', account: 'owner@example.com', calendar_id: 'primary', event_id: 'run1', change: 'created', title: 'Morning run', starts_at: new Date(NOW - 91 * 60_000).toISOString(), ends_at: ends } });
    });
    expect(asked.outcomes).toEqual(['speak']);
    expect(JSON.parse(asked.kept)).toEqual([expect.objectContaining({ id: `loop:check_up:run1@${ends}`, replies: ['Done', 'Partly', 'Skipped'], checkUp: true })]);
  });
  it('a run that closes without end_run sends nothing, whatever it wrote', async () => {
    const result = await run('run-end-none', []);
    expect(result.outcomes).toEqual(['silent']);
    expect(result.kept).not.toContain('Done.');
  });
});
