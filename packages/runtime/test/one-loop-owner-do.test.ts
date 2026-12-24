import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { loopBook } from '../src/channels/loops';
import { setHealthModelUse } from '../src/ingress/health-consent';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { BEAT_NOTE, BEAT_PREFIX, DEFAULT_FACTS_SPACING_MINUTES, FACTS_MERGE_MS, loopJobs } from '../src/tasks/loop-jobs';
import { COST_MONTH_KEY } from '../src/observability/cost-rollup';
import { ensureSchema } from '../src/tracer/schema';
import { withChatSafety } from '../src/conversation/safety-flag';
import { homeCardBook } from '../src/channels/home-card';
import { memoryFiles } from '../src/memory/memory-files';
import { toldToday } from '../src/output/told-today';
import { LLM_TOOL_TURNS_MAX, OPENAI_PROVIDER, OWNER_MODELS } from '@waldo/contracts';
import { presenceAuthority } from './helpers/directory-presence';
import { nothingToSend, sends } from './helpers/run-end';
import { peoplePassSettled } from './helpers/people-pass';

// The one loop through the real owner object: the alarm runs the loop book's due job as one model run over the run context,
// a row of the retired Brief kind drains, and the alarm re-arms for the loop book's next job.
const model = vi.hoisted(() => ({ requests: [] as string[], onCall: null as null | ((sent: string) => void), toolFirst: false, toolName: 'told_today', toolArgs: '{}', end: '', reply: 'Done.', chatFails: false, judge: null as null | ((sent: string) => string), chatTool: null as null | string, toolOutputs: [] as string[],
  answer: null as null | ((request: import('../src/llm/provider').LLMGatewayRequest, sent: string) => Record<string, unknown> | 'ceiling' | null) }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const { isNotePass, notePassDone } = await import('./helpers/note-pass');
    if (isNotePass(request.request)) return notePassDone(request.request.model);
    const sent = JSON.stringify(request);
    model.requests.push(sent);
    model.onCall?.(sent);
    if (model.chatFails && !sent.includes('This run:') && !request.request.response_format) throw new Error('scripted chat failure');
    model.toolOutputs.push(...(request.request.tool_turns ?? []).map(turn => turn.output));
    const scripted = model.answer?.(request, sent);
    if (scripted === 'ceiling') return { ok: false as const, code: 'oversize' as const, error: 'context_ceiling: request past the ceiling', retry: { allowed: false } };
    if (scripted) return { ok: true as const, data: { model: request.request.model, text: '', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0, ...scripted } };
    // An owner turn's first call takes the scripted tool when there is one; its next answers in words.
    if (model.chatTool && !sent.includes('This run:') && !request.request.response_format && !request.request.tool_turns?.length) {
      return { ok: true as const, data: { model: request.request.model, text: '', tool_calls: [{ call_id: 'h1', name: model.chatTool, arguments: '{}' }], input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
    }
    // A loop run's first call takes the scripted tool when there is one; its next ends the run with the scripted end_run call.
    const first = model.toolFirst && sent.includes('This run:') && !sent.includes('told_today_result_marker') && model.requests.filter(r => r.includes('This run:')).length === 1;
    const ends = !first && sent.includes('This run:') && request.request.tools?.some(tool => tool.name === 'end_run');
    const call = first ? { call_id: 'c1', name: model.toolName, arguments: model.toolArgs } : ends ? { call_id: 'end', name: 'end_run', arguments: model.judge?.(sent) ?? model.end } : null;
    return { ok: true as const, data: { model: request.request.model, text: request.request.response_format ? '{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : call ? '' : model.reply, ...(call ? { tool_calls: [call] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');
const { runLease } = await import('../src/tasks/run-lease');

const OWNER_ID = '5b2d7e10-4c3a-4f8e-9a61-7d0c2e4b6f13';
const mailRoute = { doName: '' };
// What the owner object sent to Langfuse, when a test gives it Langfuse keys.
const traced: string[] = [];
const SPEAK = JSON.stringify(sends('Morning. The deck is due at noon.'));
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
// A fixed day years ahead: the scheduler's alarm runs on the real clock, so every time it arms is still to come, and the day
// does not depend on whatever clock another test file left behind when this module loaded.
const DAY = '2031-03-12';
const NOW = Date.parse(`${DAY}T05:00:00Z`);

beforeEach(() => {
  model.requests = []; model.onCall = null; model.toolFirst = false; model.toolName = 'told_today'; model.toolArgs = '{}'; mailRoute.doName = ''; model.end = SPEAK; model.reply = 'Done.'; model.chatFails = false; model.judge = null; model.chatTool = null; model.toolOutputs = []; model.answer = null;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://langfuse.fixture.invalid/')) { traced.push(String(init?.body)); return new Response(null, { status: 200 }); }
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    if (fn === 'owner_runtime_authority') { const asked = JSON.parse(String(init?.body)) as { p_do_name: string }; return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' }); }
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'app_session_authority') { const asked = JSON.parse(String(init?.body)) as { p_do_name: string; p_session_hash: string }; return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 }); }
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'console_session_inventory') return Response.json([{ session: 'a'.repeat(64), created_at: new Date(NOW).toISOString(), last_seen_at: new Date(Date.now()).toISOString(), expires_at: new Date(Date.now() + 12 * 3_600_000).toISOString(), rotated_to: null, signed_in_at: new Date(NOW).toISOString() }]);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'route_agent_mail') return Response.json(mailRoute.doName ? [{ do_name: mailRoute.doName, timezone: 'UTC', owner_id: OWNER_ID, owner_email: 'owner@owner.test' }] : []);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const LANGFUSE = { LANGFUSE_PUBLIC_KEY: 'pk-fixture', LANGFUSE_SECRET_KEY: 'sk-fixture', LANGFUSE_BASE_URL: 'https://langfuse.fixture.invalid' };
const drive = (name: string, fenceMidRun = false, google = false, traces = false, setup?: (state: DurableObjectState) => void) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  if (fenceMidRun) model.toolFirst = true;
  if (fenceMidRun) model.onCall = sent => { if (sent.includes('This run:')) runLease(state.storage.sql, Date.now).fenceForOwner(); };
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name);
  state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  setup?.(state);
  if (google) await state.storage.put('google:accounts', [{ id: 'g-1', email: 'owner@example.test', refresh_token: 'synthetic-refresh' }]);
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  await scheduler.schedule({ id: 'brief-seed', kind: 'brief', payloadRefs: { id: 'brief-seed' }, occurrenceAt: NOW - 60 * 60_000, dueAt: NOW - 60 * 60_000 });
  const book = () => loopJobs(state.storage.sql, scheduler, Date.now);
  await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
  const owner = new OwnerDO(state, { ...env, ...directory, ...(traces ? LANGFUSE : {}), OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
  try {
    await state.storage.deleteAlarm();
    await owner.alarm();
    return {
      alarm: await state.storage.getAlarm(),
      loopDue: scheduler.nextWake(),
      job: book().get('follow_up:seed:0'),
      nextBaseline: book().get(`baseline:brief:${DAY}`),
      briefRow: scheduler.read('brief-seed'),
      hops: state.storage.sql.exec<{ hop: string; note: string | null }>("SELECT hop, note FROM trace_log WHERE hop IN ('one_loop', 'schedule_entry')").toArray(),
    };
  } finally { await state.storage.deleteAlarm(); }
});

describe('the one loop through the owner object', () => {
  it('runs the due loop job once over the run context, drains a retired Brief row, and re-arms for the next job', async () => {
    const outcome = await drive('one-loop-on');
    const loopRuns = model.requests.filter(text => text.includes('This run: Check whether the deck went out.'));
    expect(loopRuns).toHaveLength(1);
    expect(loopRuns[0]).toContain('New since the last run');
    // The inventory names each source a tool offered here reads; look-up findings wait for their consent, Drive for its account.
    expect(loopRuns[0]).not.toContain('contacts and the people');
    expect(loopRuns[0]).not.toContain('look-up findings');
    expect(loopRuns[0]).not.toContain('Drive and Docs');
    expect(outcome.job).toMatchObject({ status: 'done' });
    expect(outcome.hops).toContainEqual({ hop: 'one_loop', note: 'speak' });
    expect(outcome.hops).toContainEqual({ hop: 'schedule_entry', note: 'retired_kind' });
    expect(outcome.briefRow).toBeNull();
    expect(outcome.nextBaseline).toMatchObject({ status: 'armed', due_at: Date.parse(`${DAY}T07:30:00Z`) });
    expect(outcome.alarm).not.toBeNull();
    expect(outcome.alarm!).toBeLessThanOrEqual(Date.parse(`${DAY}T07:30:00Z`));
  });
  it("the run sees today's Home card: none yet, then the words on it and when it was written", async () => {
    await drive('one-loop-home-none');
    const none = model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!;
    expect(none).toContain('no card for today');
    model.requests.length = 0;
    await drive('one-loop-home-written', false, false, false, state => homeCardBook(state.storage.sql).write({ card_id: 'home:1', text: 'Deck due at noon; you slept short.', written_at: NOW - 30 * 60_000, day: DAY, outside: false }));
    const written = model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!;
    expect(written).toContain('Deck due at noon; you slept short.');
    expect(written).toContain('04:30');
    // On the run's menu from its first round, not one find_tools hop away.
    const menu = (JSON.parse(written) as { request: { tools?: Array<{ name: string; defer_loading?: boolean }> } }).request.tools ?? [];
    expect(menu.find(tool => tool.name === 'write_home_card')).toMatchObject({ name: 'write_home_card' });
    expect(menu.find(tool => tool.name === 'write_home_card')?.defer_loading).not.toBe(true);
  });
  it('the run is shown what came after its earlier messages, on its own message and not in the cached system text', async () => {
    await drive('one-loop-reply-pattern', false, false, false, state => {
      toldToday(state.storage.sql).recordWaldo({ id: 'outbox:loop:beat:1', at: NOW - 30 * 60 * 60_000, surface: 'app', kind: 'said', text: 'Unanswered words' });
    });
    const { request } = JSON.parse(model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!) as { request: { system?: unknown; messages: unknown[] } };
    expect(JSON.stringify(request.messages.at(-1))).toContain(`No answer to the last 1, since 2031-03-10 23:00.`);
    expect(JSON.stringify(request.system ?? '')).not.toContain('No answer to the last');
  });
  it('the run is told where past conversations, every earlier fact, a person and a phone day are read', async () => {
    await drive('one-loop-inventory-history');
    const run = model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!;
    expect(run).toContain('search_history');
    expect(run).toContain(': whats_new_since');
    expect(run).toContain(': person_view');
    expect(run).toContain(': device_day');
  });
  it("the run is told what's ahead: the calendar ranges to read and how many open loops fall due, with no title in the pointer", async () => {
    await drive('one-loop-whats-ahead', false, false, false, state => {
      loopBook(state.storage.sql, { newId: () => 'loop-1', now: Date.now }).open({ title: 'Send Priya the deck', due: `${DAY}T15:00` });
    });
    const run = model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!;
    const ahead = JSON.parse(run).request.messages.map((message: { content: unknown }) => JSON.stringify(message.content)).join('').split("What's ahead")[1]!.split('What exists')[0]!;
    expect(ahead).toContain(`${DAY}T05:00:00+00:00`);
    expect(ahead).toContain(`${DAY}T23:59:59+00:00`);
    expect(ahead).toContain(`Open loops: 1 due by 2031-03-19, the first ${DAY} 15:00`);
    expect(ahead).not.toContain('Priya');
    expect(run).toContain('Open loops Waldo is on');
  });
  it('a run Waldo starts sees a mail follow-up, quoted as data, and with health on, the health history reads', async () => {
    await drive('one-loop-mail-loop-health', false, false, false, state => {
      setHealthModelUse(state.storage.kv, true);
      const loops = loopBook(state.storage.sql, { newId: () => 'mail-1', now: Date.now });
      state.storage.sql.exec('INSERT INTO observed_mail (source_ref, thread_id, observed_at, message_id, update_id) VALUES (?, ?, ?, ?, ?)', 'gmail:thread-1', 'thread-1', NOW, 'm-1', 1);
      loops.open({ title: 'Confirm the venue with Priya', due: `${DAY}T16:00`, source_ref: 'gmail:thread-1' });
    });
    const run = model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!;
    expect(run).toContain('mail follow-up, completion unknown: \\"Confirm the venue with Priya\\"');
    expect(run).toContain(': query_health');
  });
  it('with a Google account connected, the run is told contacts exist and the tool that reads them', async () => {
    await drive('one-loop-inventory-google', false, true);
    const run = model.requests.find(text => text.includes('This run: Check whether the deck went out.'));
    expect(run).toContain('- contacts and the people the owner has emailed: search_contacts');
  });
  it('an owner message that arrives mid-wake fences it at the next safe point: nothing goes out and the wake is placed again', async () => {
    const outcome = await drive('one-loop-fenced', true);
    // The first model call asked for a tool; the fence lands during it, so the run stops before its next model call.
    expect(model.requests.filter(text => text.includes('This run:'))).toHaveLength(1);
    expect(outcome.job).toMatchObject({ status: 'armed' });
    expect(outcome.hops).toContainEqual({ hop: 'one_loop', note: expect.stringContaining('fenced') });
    expect(outcome.hops.some(row => row.hop === 'one_loop' && row.note === 'speak')).toBe(false);
  });
});

describe('a loop run past the tool rounds one request carries', () => {
  it('finishes: its early rounds become its own summary, every result keeps an id, and an early read comes back by its id', async () => {
    const notes = 'The quote for Asha is due Friday at noon.';
    const rounds = LLM_TOOL_TURNS_MAX + 6, summary = 'Early rounds: the notes say the quote for Asha is due Friday at noon.';
    const summaries: string[] = [], loopTurns: number[] = [];
    let first = '', readBack = '';
    model.answer = (request, sent) => {
      if (sent.includes('Summarise the tool rounds below')) { summaries.push(sent); return { text: summary }; }
      if (!sent.includes('This run:') || !request.request.tools?.some(tool => tool.name === 'end_run')) return null;
      const turns = request.request.tool_turns ?? [];
      loopTurns.push(turns.length);
      if (turns.length > 0 && !first) first = turns[0]!.output;
      const done = loopTurns.length - 1;
      if (done < rounds) return { tool_calls: [{ call_id: `r${done}`, name: 'memory_files', arguments: '{"command":"view","path":"notes"}' }] };
      if (done === rounds) {
        const id = /- memory_files \{[^}]*\}: read_tool_output (\S+)/.exec(turns[0]!.output)?.[1];
        return { tool_calls: [{ call_id: 'back', name: 'read_tool_output', arguments: JSON.stringify({ id: id ?? 'none' }) }] };
      }
      readBack = turns.at(-1)!.output;
      return { tool_calls: [{ call_id: 'end', name: 'end_run', arguments: SPEAK }] };
    };
    const outcome = await drive('one-loop-past-the-rounds', false, false, false, state =>
      void memoryFiles(state.storage.sql).insert({ name: 'notes', read_revision: 0, lines: [{ text: notes, by: 'waldo', outside: false }], written_by: 'waldo', reason: 'an earlier run', run_id: null, at: NOW }));
    expect(outcome.job).toMatchObject({ status: 'done' });
    expect(outcome.hops).toContainEqual({ hop: 'one_loop', note: 'speak' });
    // The model summarised the rounds it set aside once, with the early read in what it was given.
    expect(first).toContain('Friday at noon');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain('Friday at noon');
    // No request replays more rounds than one carries, and the first kept round leads with the summary.
    expect(Math.max(...loopTurns)).toBeLessThanOrEqual(LLM_TOOL_TURNS_MAX);
    const last = model.requests.filter(text => text.includes('This run:') && text.includes(summary));
    expect(last.length).toBeGreaterThan(0);
    // The first round's result, read back by the id the note named, is what the read found.
    expect(readBack).toContain('Friday at noon');
  });
});

describe('a loop run whose call the model\'s ceiling refuses', () => {
  it('after a tool ran, sets its rounds aside behind their ids and the model\'s summary, tries again, and finishes', async () => {
    let refusals = 0, calls = 0;
    let retried: readonly import('@waldo/contracts').LLMToolTurn[] = [];
    model.answer = (request, sent) => {
      if (sent.includes('Summarise the tool rounds below')) return { text: 'Early rounds: read the notes three times.' };
      if (!sent.includes('This run:') || !request.request.tools?.some(tool => tool.name === 'end_run')) return null;
      const turns = request.request.tool_turns ?? [], aside = turns[0]?.output.startsWith('[Earlier in this run') === true;
      if (turns.length === 3 && !aside) { refusals += 1; return 'ceiling'; }
      if (aside) retried = turns;
      calls += 1;
      return { tool_calls: [calls <= 3 ? { call_id: `r${calls}`, name: 'memory_files', arguments: '{"command":"view","path":"notes"}' } : { call_id: 'end', name: 'end_run', arguments: SPEAK }] };
    };
    const outcome = await drive('one-loop-ceiling-refused');
    expect(refusals).toBeGreaterThan(0);
    expect(outcome.job).toMatchObject({ status: 'done' });
    expect(outcome.hops).toContainEqual({ hop: 'one_loop', note: 'speak' });
    expect(retried.map(turn => turn.call.call_id)).toEqual(['r3']);
    expect(retried[0]!.output).toContain('Early rounds: read the notes three times.');
    expect(retried[0]!.output).toMatch(/- memory_files \{[^}]*\}: read_tool_output \S+/);
  });
});

describe('loop console lines', () => {
  const printed = async (name: string, failingTool: boolean) => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    if (failingTool) { model.toolFirst = true; model.toolName = 'no_such_tool'; }
    try { await drive(name); } finally { spy.mockRestore(); }
    return lines.flatMap(line => { try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; } });
  };
  it('a successful run prints one run_end line with its composer phases, then its note pass, and no other hop that succeeded', async () => {
    const lines = await printed('one-loop-console-ok', false);
    // Besides run_end, a run prints its loop_run_start line and one model_served line per model call; neither is a hop.
    const run = lines.filter(line => String(line.trace).startsWith('loop_') && line.hop !== undefined);
    expect(run.map(line => line.hop)).toEqual(['run_end', 'llm_memory_note', 'owner_note']);
    expect(lines.filter(line => line.event === 'loop_run_start')).toEqual([expect.objectContaining({ trace: run[0]!.trace, held: null })]);
    // Each model call names the run it served, so its cache split joins what started the run.
    const served = lines.filter(line => line.event === 'model_served');
    expect(served.length).toBeGreaterThan(0);
    expect(served.every(line => line.trace === run[0]!.trace && line.role === 'loop' && typeof line.cache_write_1h === 'number')).toBe(true);
    // One cost line per settled run: what started it, how it ended, and the same calls and dollars its model_served lines add up to.
    const costs = lines.filter(line => line.event === 'run_cost');
    expect(costs).toEqual([expect.objectContaining({ trace: run[0]!.trace, trigger: expect.stringMatching(/^(facts|timer|baseline|beat)$/), outcome: 'speak', calls: served.length })]);
    const sum = (key: string) => served.reduce((total, line) => total + Number(line[key]), 0);
    expect(costs[0]).toMatchObject({ input: sum('input'), cached: sum('cached'), cache_write: sum('cache_write'), cache_write_1h: sum('cache_write_1h'), output: sum('output'), first_input: served[0]!.input });
    expect(costs[0]!.usd).toBeCloseTo(sum('usd'), 9);
    expect(Object.keys(run[0]!.composer_phase as object).length).toBeGreaterThan(0);
    // The model's reason is the run's record, not a log line.
    expect(run[0]).toMatchObject({ code: 'send' });
    expect(run[0]).not.toHaveProperty('detail');
    expect(JSON.stringify(lines)).not.toContain('worth telling the owner now');
    expect(lines.filter(line => line.ok === true && line.hop !== 'run_end' && line.hop !== undefined && 'trace' in line && line.hop !== 'alarm')).toEqual([]);
    expect(lines.some(line => line.hop === 'alarm' && line.code === 'nothing_due')).toBe(false);
  });
  it('a loop run reaches Langfuse as one trace closed on its one_loop line, filed under the owner, not the app subject', async () => {
    traced.length = 0;
    await drive('one-loop-traced', false, false, true);
    await vi.waitFor(() => expect(traced.some(body => body.includes('"app.loop"'))).toBe(true), { timeout: 5_000, interval: 20 });
    const users = new Set([...traced.join('\n').matchAll(/"langfuse\.user\.id","value":\{"stringValue":"([^"]+)"/g)].map(match => match[1]));
    expect(users.size).toBe(1);
    expect([...users][0]).not.toMatch(/^app:/);
  });
  it('a failing hop prints with its error', async () => {
    const lines = await printed('one-loop-console-failed', true);
    const failed = lines.find(line => line.hop === 'tool_no_such_tool');
    expect(failed).toMatchObject({ ok: false });
    expect(failed!.error ?? failed!.code).toBeTruthy();
  });
});

describe('the inbox from lane A', () => {
  it('appendFacts stores each fact once and wakes the loop through the merge window', async () => {
    const { inboundEmailFact } = await import('../src/ingress/email');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-inbox')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      const fact = inboundEmailFact({ handle: 'waldo', rowId: 'mail-1', from: 'sam@example.com', admittedAt: NOW });
      expect(await owner.appendFacts([fact, fact])).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 0));
      const wakes = state.storage.sql.exec<{ id: string }>("SELECT id FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed'").toArray();
      expect(wakes).toHaveLength(1);
    });
  });
  it('a run reaches request_phone_sync by name and is told the ask is best effort', async () => {
    model.toolFirst = true; model.toolName = 'request_phone_sync'; model.toolArgs = JSON.stringify({ topics: ['health_ingest', 'phone_calendar'], reason: 'Checking how the night went before the 9:00.' });
    const outcome = await drive('one-loop-phone-pull');
    expect(outcome.hops).not.toContainEqual(expect.objectContaining({ hop: 'tool_no_such_tool' }));
    const after = model.requests.filter(sent => sent.includes('This run:')).at(-1) ?? '';
    expect(after).toContain('best_effort');
    expect(after).toContain('request_id');
  });

  it("an upload that answers Waldo's ask for fresh phone data becomes one fact naming the ask, once", async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-sync-answer')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      state.storage.kv.put('live_sync_model_requests_v1', [{ seq: 4, at: NOW, open: ['health_ingest', 'contacts'] }]);
      expect(await owner.phoneSyncAnswered('health_ingest', 5)).toBe(1);
      expect(await owner.phoneSyncAnswered('health_ingest', 6)).toBe(0);
      expect(await owner.phoneSyncAnswered('contacts', 3)).toBe(0);
      const facts = state.storage.sql.exec<{ dedupe_key: string; body: string }>("SELECT dedupe_key, body FROM inbox_facts WHERE dedupe_key LIKE 'phone_sync:%'").toArray();
      expect(facts.map(fact => [fact.dedupe_key, JSON.parse(fact.body).sync])).toEqual([['phone_sync:sync-4:health_ingest', { request_id: 'sync-4', topic: 'health_ingest' }]]);
    });
  });
});

describe('ingress queue delivery', () => {
  it('a Gmail push becomes facts and one wake, and a redelivered push stores nothing twice', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-ingress')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      state.storage.kv.put('do_name', 'one-loop-ingress');
      state.storage.kv.put('inbox_mail_cursors_v1', { 'conn-1': { history_id: '100' } });
      const mail = { id: 'msg-1', thread_id: 't-1', from: 'Sam <sam@example.com>', subject: 'Offsite dates', snippet: 'Can you do the 12th?', at: new Date(NOW).toISOString(), labels: ['INBOX'], history_id: '101' };
      const google = { mailFactsPage: async () => ({ state: 'page' as const, items: [mail], states: [], next_page_token: null, history_id: '101' }), calendarDelta: async () => { throw new Error('unused'); } };
      (owner as unknown as { setup(): unknown }).setup = () => ({ ingressGoogle: async (connection: string) => connection === 'conn-1' ? google : null });
      const push = { v: 1 as const, trace_id: 'trace-gmail-01', do_name: 'one-loop-ingress', source: 'gmail' as const, dedupe_key: 'gmail-101', received_at: NOW, payload: { account: 'conn-1', history_id: '101' } };
      expect(await owner.appendIngress([push])).toEqual({ state: 'applied', facts: 1, handed: 0, skipped: 0 });
      state.storage.kv.put('inbox_mail_cursors_v1', { 'conn-1': { history_id: '100' } });
      expect(await owner.appendIngress([push])).toEqual({ state: 'applied', facts: 0, handed: 0, skipped: 0 });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM inbox_facts").one().n).toBe(1);
      expect(state.storage.sql.exec("SELECT id FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed'").toArray()).toHaveLength(1);
      expect(await owner.appendIngress([{ ...push, payload: { account: 'gone', history_id: '102' } }])).toMatchObject({ skipped: 1 });
    });
  });
});

describe('calendar ingress', () => {
  it('a Calendar push\'s new facts reach the calendar readers once; a redelivery reaches nothing', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-gcal')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      state.storage.kv.put('do_name', 'one-loop-gcal');
      state.storage.kv.put('calendar_channels_v1', { 'owner@example.test': { primary: { channelId: 'chan-1', resourceId: 'res-1', expiration: NOW + 86_400_000, connection: null, highest: 0 } } });
      state.storage.kv.put('inbox_calendar_tokens_v1', { 'owner@example.test|primary': 'sync-1' });
      const event = { id: 'evt-1', title: 'Design review', start: new Date(NOW + 3_600_000).toISOString(), end: new Date(NOW + 5_400_000).toISOString(), all_day: false, status: 'confirmed', created: new Date(NOW - 86_400_000).toISOString(), etag: 'e1' };
      const google = { mailFactsPage: async () => { throw new Error('unused'); }, calendarDelta: async () => ({ state: 'delta' as const, sync_token: 'sync-2', events: [event] }) };
      const landed: unknown[] = [];
      (owner as unknown as { setup(): unknown }).setup = () => ({ ingressGoogle: async () => google, calendarFactsLanded: async (facts: readonly unknown[]) => { landed.push(...facts); } });
      const push = (n: number) => ({ v: 1 as const, trace_id: `trace-gcal-0${n}`, do_name: 'one-loop-gcal', source: 'gcal' as const, dedupe_key: `gcal-${n}`, received_at: NOW, payload: { channel_id: 'chan-1', message_number: n } });
      expect(await owner.appendIngress([push(1)])).toMatchObject({ state: 'applied', facts: 1 });
      expect(landed).toEqual([expect.objectContaining({ kind: 'calendar', event_id: 'evt-1', change: 'updated', title: 'Design review' })]);
      expect(await owner.appendIngress([push(2)])).toMatchObject({ state: 'applied', facts: 0 });
      expect(landed).toHaveLength(1);
    });
  });
});

describe('background task results', () => {
  it('a task the brain started comes back as one inbox fact and one wake, read with check_task', async () => {
    const { jobBook } = await import('../src/tasks/jobs');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-task')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      let n = 0;
      const book = jobBook(state.storage.sql, { now: Date.now, newId: () => `job${(n += 1).toString().padStart(9, '0')}`, newToken: () => `tok-${n += 1}` });
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'loop-task-1', origin: 'loop', surface: 'app', brief: { title: 'Compare the two offsite venues', instructions: 'Read both quotes.' } as never, dueAt: Date.now(), deadlineAt: Date.now() + 3_600_000 });
      const ended = (owner as unknown as { taskEndedFact(id: string, outcome: unknown): void }).taskEndedFact.bind(owner);
      ended(job.id, { kind: 'result', result: {} });
      ended(job.id, { kind: 'result', result: {} });
      await new Promise(resolve => setTimeout(resolve, 0));
      const facts = state.storage.sql.exec<{ dedupe_key: string }>('SELECT dedupe_key FROM inbox_facts').toArray();
      expect(facts.map(row => row.dedupe_key)).toEqual([`task:${job.id}:finished`]);
      expect(state.storage.sql.exec("SELECT id FROM loop_timer_notes WHERE kind = 'facts' AND status = 'armed'").toArray()).toHaveLength(1);
      const { loopInboxPort } = await import('../src/inbox/loop-port');
      const { inboxStore } = await import('../src/inbox/store');
      expect(loopInboxPort(inboxStore(state.storage.sql)).since(null, 10).facts[0]).toMatchObject({ source: 'task', read_with: `check_task ${job.id}` });
    });
  });
});

describe('direct pushes', () => {
  it('a Gmail push that reaches the object directly becomes inbox facts, not a triage sweep', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-direct')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      state.storage.kv.put('do_name', 'one-loop-direct');
      state.storage.kv.put('inbox_mail_cursors_v1', { 'conn-1': { history_id: '100' } });
      const mail = { id: 'msg-9', thread_id: 't-9', from: 'Sam <sam@example.com>', subject: 'Agenda', snippet: 'See attached', at: new Date(NOW).toISOString(), labels: ['INBOX'], history_id: '101' };
      const google = { mailFactsPage: async () => ({ state: 'page' as const, items: [mail], states: [], next_page_token: null, history_id: '101' }), calendarDelta: async () => { throw new Error('unused'); } };
      (owner as unknown as { setup(): unknown }).setup = () => ({ ingressGoogle: async () => google });
      const push = (owner as unknown as { gmailPush(r: Request): Promise<Response> }).gmailPush.bind(owner);
      await push(new Request('https://do/gmail', { method: 'POST', headers: { 'x-waldo-gmail-connection': 'conn-1', 'x-waldo-gmail-history': '101' } }));
      expect(state.storage.sql.exec<{ dedupe_key: string }>('SELECT dedupe_key FROM inbox_facts').toArray().map(row => row.dedupe_key)).toEqual(['mail:conn-1:msg-9']);
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM schedule WHERE kind = 'pre_brief_sweep'").one().n).toBe(0);
    });
  });
});

describe('owner question answers', () => {
  it('right after a run, a new mail waits out the spacing, and the owner\'s answer to that run wakes it in the merge window', async () => {
    const { inboundEmailFact } = await import('../src/ingress/email');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('spacing-answer')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      const ranAt = Date.now();
      jobs.ran(ranAt);
      expect(await owner.appendFacts([inboundEmailFact({ handle: 'waldo', rowId: 'mail-after-run', from: 'sam@example.com', admittedAt: NOW })])).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 0));
      const due = () => state.storage.sql.exec<{ due_at: number }>("SELECT s.due_at FROM loop_timer_notes n JOIN schedule s ON s.id = n.id WHERE n.kind = 'facts' AND n.status = 'armed'").toArray().map(row => row.due_at);
      expect(due()).toEqual([ranAt + DEFAULT_FACTS_SPACING_MINUTES * 60_000]);
      const answered = Date.now();
      expect(await owner.answerWaiter({ kind: 'run', runId: 'loop:r1' }, 'q1', 'Yes, move it')).toBe('woke');
      expect(due()).toHaveLength(1);
      expect(due()[0]).toBeLessThanOrEqual(Date.now() + FACTS_MERGE_MS);
      expect(due()[0]).toBeGreaterThanOrEqual(answered);
    });
  });
  it('an answer resumes the task that waited on it with the answer as the owner\'s steer, once', async () => {
    const { jobBook, jobCheckpoint } = await import('../src/tasks/jobs');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('question-resume')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' });
      let n = 0;
      const book = jobBook(state.storage.sql, { now: Date.now, newId: () => `job${(n += 1).toString().padStart(9, '0')}`, newToken: () => `tok-${n += 1}` });
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'question-task', origin: 'loop', surface: 'app', brief: { title: 'Book the venue' } as never, dueAt: Date.now(), deadlineAt: Date.now() + 3_600_000 });
      state.storage.sql.exec("UPDATE task_jobs SET status = 'awaiting_owner' WHERE id = ?", job.id);
      expect(await owner.answerWaiter({ kind: 'task', jobId: job.id }, 'q1', 'The 12th works')).toBe('resumed');
      const row = book.get(job.id)!;
      expect(row.status).toBe('queued');
      expect(jobCheckpoint(row).steers?.map(steer => [steer.key, steer.text])).toEqual([['answer:q1', 'The 12th works']]);
      expect(await owner.answerWaiter({ kind: 'task', jobId: job.id }, 'q1', 'The 12th works')).toBe('steered');
      expect(jobCheckpoint(book.get(job.id)!).steers).toHaveLength(1);
      state.storage.sql.exec("UPDATE task_jobs SET status = 'cancelled', settled_at = ? WHERE id = ?", Date.now(), job.id);
      expect(await owner.answerWaiter({ kind: 'task', jobId: job.id }, 'q2', 'never mind')).toBe('closed');
    });
  });
});

// Mail to the owner's Waldo address under the one loop: it runs no turn of its own. The alarm hands it to the loop as one
// pointer fact; the loop's run reads it whole with read_thread and answers once.
describe('mail to the Waldo address', () => {
  const mailToWaldo = async (name: string, check: (state: DurableObjectState) => void = () => undefined, config: Record<string, string> = {}) => {
    mailRoute.doName = name;
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, AGENT_MAIL_DOMAIN: 'mail.test.invalid', ...config });
      try {
        await state.storage.deleteAlarm();
        const raw = new TextEncoder().encode(['From: Owner <owner@owner.test>', 'To: priya@mail.test.invalid', 'Subject: Lunch plan', 'Message-ID: <m1@owner.test>', 'Content-Type: text/plain; charset=utf-8', '', 'Can we move lunch to 1pm on Friday?', ''].join('\r\n'));
        expect(await owner.admitAgentMail(name, { handle: 'priya', messageId: 'm1@owner.test', inReplyTo: [], references: [], from: ['owner@owner.test'], ownerEmail: 'owner@owner.test', raw })).toBe('admitted');
        await owner.alarm();
        // Handed over: one fact that names the sender and the row, and none of the mail's words.
        const facts = state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE kind = 'mail'").toArray();
        expect(facts).toHaveLength(1);
        const fact = JSON.parse(facts[0]!.body) as { thread_id: string; from: string; subject: string; first_lines: string };
        expect(fact).toMatchObject({ from: 'owner@owner.test', subject: '', first_lines: '', thread_id: expect.stringMatching(/^inbound:mail-/) });
        expect(JSON.stringify(state.storage.sql.exec('SELECT * FROM inbox_facts').toArray())).not.toMatch(/Lunch plan|1pm/);
        expect(model.requests.some(text => text.includes("Waldo address"))).toBe(false);
        // The facts run comes after its merge window and reads the mail by the fact's pointer.
        model.toolFirst = true; model.toolName = 'read_thread'; model.toolArgs = JSON.stringify({ thread_id: fact.thread_id });
        vi.setSystemTime(NOW + 3 * 60_000);
        await owner.alarm();
        const runs = model.requests.filter(text => text.includes('This run:'));
        expect(runs[0]).toContain(`read_thread {\\"thread_id\\":\\"${fact.thread_id}\\"}`);
        expect(runs.some(text => text.includes('1pm on Friday') && text.includes('outside text'))).toBe(true);
        const hops = state.storage.sql.exec<{ hop: string; note: string | null }>("SELECT hop, note FROM trace_log WHERE hop = 'one_loop'").toArray();
        expect(hops).toEqual([{ hop: 'one_loop', note: 'speak' }]);
        // Read once: the bytes are gone, and another alarm hands nothing over again.
        expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM agent_mail_raw').one().n).toBe(0);
        await owner.alarm();
        expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM inbox_facts WHERE kind = 'mail'").one().n).toBe(1);
        check(state);
      } finally { await state.storage.deleteAlarm(); }
    });
  };
  it('one mail: no mail turn, one pointer fact, one loop run that reads it whole, and one reply', () => mailToWaldo('one-loop-agent-mail'));
  // Production's config said ONE_LOOP "0" until the switch went: a deploy that still carries it, flat or among the switches,
  // has no mail turn to fall back to, so the mail still reaches only the loop.
  it('with the old switch still set to "0" in the config, mail still reaches only the loop', () =>
    mailToWaldo('one-loop-agent-mail-old-switch', undefined, { ONE_LOOP: '0', WALDO_SWITCHES: JSON.stringify({ ONE_LOOP: '0' }) }));
  // The owner writing to Waldo in distress: the loop's answer to that mail carries the country line, never the flag line.
  it('a flagged answer to the owner\'s own mail reaches them with the country line', () => {
    model.end = JSON.stringify(sends('I read your mail. I am here with you.', { safety: 'self_harm' }));
    const line = withChatSafety('x\n{"safety":"self_harm"}', 'UTC', null).slice(1).trim();
    return mailToWaldo('one-loop-agent-mail-crisis', state => {
      const kept = JSON.stringify([...state.storage.kv.list()].filter(([key]) => !key.startsWith('trace')));
      expect(line.length).toBeGreaterThan(0);
      expect(kept).toContain('I read your mail. I am here with you.');
      expect(kept).toContain(JSON.stringify(line).slice(1, 40));
    });
  });
});

describe('a loop run whose model keeps failing', () => {
  it('is retried on growing waits through the owner object, never paused for a day, and runs once the model is back', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-model-down')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      const name = 'one-loop-model-down';
      state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
      const book = () => loopJobs(state.storage.sql, scheduler, Date.now);
      await book().arm({ id: 'follow_up:down:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'See whether the deck went out.', set_by: 'model' });
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
      const row = () => state.storage.sql.exec<{ status: string; due_at: number }>("SELECT status, due_at FROM schedule WHERE id = 'follow_up:down:0'").toArray()[0];
      model.onCall = sent => { if (sent.includes('This run:')) throw new Error('provider down'); };
      try {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          await state.storage.deleteAlarm();
          await owner.alarm();
          expect(row()).toMatchObject({ status: 'armed' });
          expect(row()!.due_at - Date.now()).toBeLessThanOrEqual(60 * 60_000);
          vi.setSystemTime(row()!.due_at + 1);
        }
        expect(model.requests.filter(text => text.includes('This run: See whether the deck went out.')).length).toBeGreaterThanOrEqual(4);
        model.onCall = null;
        await state.storage.deleteAlarm();
        await owner.alarm();
        expect(book().get('follow_up:down:0')).toMatchObject({ status: 'done' });
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});

describe('the owner turned the daily Brief off', () => {
  it('the Brief still runs through the owner object, is told the setting, and its message is held', async () => {
    const { schedulePreferences } = await import('../src/channels/schedule-preferences');
    const { loopBook } = await import('../src/channels/loops');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('one-loop-brief-off')), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      const name = 'one-loop-brief-off';
      state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      schedulePreferences(state.storage.sql, loopBook(state.storage.sql, { newId: () => crypto.randomUUID(), now: Date.now })).set('daily_brief', false);
      const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
      const book = loopJobs(state.storage.sql, scheduler, Date.now);
      await book.arm({ id: `baseline:brief:${DAY}`, kind: 'baseline', due_at: NOW - 1_000, note: 'Baseline Brief: the start of the owner\'s day.', set_by: 'baseline' });
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
      try {
        await state.storage.deleteAlarm();
        await owner.alarm();
        const runs = model.requests.filter(text => text.includes('This run: Baseline Brief'));
        expect(runs).toHaveLength(1);
        expect(runs[0]).toContain('The owner turned the daily Brief off');
        expect(book.get(`baseline:brief:${DAY}`)).toMatchObject({ status: 'done', reason: 'the owner turned the daily Brief off' });
        const hops = state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray();
        expect(hops).toContainEqual({ note: 'held_consent' });
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});

// The heartbeat through the real owner object: one beat is always armed at the rhythm Waldo sets (two hours in the owner's day,
// six outside it by default), any run that settles moves it out, quiet hours hold only its message, and the spend stop holds it.
const HOUR = 3_600_000;
const at = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00Z`);
const beating = <T>(name: string, work: (h: Readonly<{ state: DurableObjectState; owner: InstanceType<typeof OwnerDO>; book: () => ReturnType<typeof loopJobs>; alarmAt: (when: number) => Promise<void>; beat: () => ReturnType<ReturnType<typeof loopJobs>['get']>[] }>) => Promise<T>, setup?: (state: DurableObjectState) => void, config: Record<string, unknown> = {}) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name);
    state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    setup?.(state);
    const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
    const book = () => loopJobs(state.storage.sql, scheduler, Date.now);
    const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, ...config });
    // A pass that delivers first (a message an earlier run left) re-arms a moment later for the schedule, as the real alarm would.
    const alarmAt = async (when: number) => {
      vi.setSystemTime(when);
      for (let pass = 0; pass < 4; pass += 1) {
        await state.storage.deleteAlarm(); await owner.alarm();
        const next = await state.storage.getAlarm();
        if (next === null || next > when + 1_000) break;
        vi.setSystemTime(Math.max(next, Date.now()));
      }
    };
    const beat = () => book().armedWith(BEAT_PREFIX).map(id => book().get(id));
    await peoplePassSettled(book());
    try { return await work({ state, owner, book, alarmAt, beat }); } finally { await state.storage.deleteAlarm(); }
  });
const beatRuns = () => model.requests.filter(text => text.includes('This run: Heartbeat:'));

describe('the heartbeat', () => {
  it('keeps one beat armed: six hours out before the Brief, two hours after a run in the owner\'s day, and the beat runs', async () => {
    await beating('beat-rhythm', async ({ alarmAt, beat }) => {
      await alarmAt(at('05:00'));
      expect(beat()).toEqual([expect.objectContaining({ kind: 'baseline', due_at: at('11:00'), note: BEAT_NOTE, set_by: 'baseline' })]);
      await alarmAt(at('07:30'));
      expect(beat()).toEqual([expect.objectContaining({ due_at: at('09:30') })]);
      await alarmAt(at('09:30'));
      expect(beatRuns()).toHaveLength(1);
      expect(beat()).toEqual([expect.objectContaining({ due_at: at('11:30') })]);
    });
  });

  it('takes the rhythm Waldo sets in a run, and the next runs keep it', async () => {
    model.end = JSON.stringify({ outcome: 'nothing_to_send', reason: 'a quiet week', timers: [{ op: 'rhythm', day_minutes: 240, night_minutes: 720, reason: 'nothing needs them this week' }] });
    await beating('beat-set-rhythm', async ({ alarmAt, beat, book }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
      await alarmAt(at('05:00'));
      expect(book().rhythm()).toEqual({ day_minutes: 240, night_minutes: 720 });
      expect(beat()).toEqual([expect.objectContaining({ due_at: at('05:00') + 12 * HOUR })]);
      model.end = SPEAK;
      await alarmAt(at('07:30'));
      expect(beat()).toEqual([expect.objectContaining({ due_at: at('07:30') + 4 * HOUR })]);
    });
  });

  it('moves out when a facts run comes first, so a busy hour makes no extra beat', async () => {
    await beating('beat-facts', async ({ alarmAt, beat, book }) => {
      await alarmAt(at('05:00'));
      expect(beat()).toEqual([expect.objectContaining({ due_at: at('11:00') })]);
      vi.setSystemTime(at('10:00'));
      const facts = await book().factsArrived();
      await alarmAt(facts.due_at!);
      expect(book().get(facts.id)).toMatchObject({ status: 'done' });
      expect(beat()).toEqual([expect.objectContaining({ due_at: facts.due_at! + 2 * HOUR })]);
      expect(beatRuns()).toHaveLength(0);
    });
  });

  it('in quiet hours the beat runs and its message waits for their end', async () => {
    let held: { deliverAt?: number } | undefined;
    await beating('beat-quiet', async ({ alarmAt, state, beat, book }) => {
      await alarmAt(at('05:00'));
      const [armed] = beat();
      await book().move(armed!.id, at('06:00'), 'model');
      await alarmAt(at('06:00'));
      expect(beatRuns()).toHaveLength(1);
      held = (state.storage.kv.get<{ id: string; deliverAt?: number }[]>('telegram_final_outbox_v1') ?? []).find(record => record.id === `loop:${armed!.id}`);
    }, state => { loopBook(state.storage.sql, { newId: () => 'q', now: Date.now }).setProactivity({ quiet_start: '04:00', quiet_end: '12:00', volume: 'high' }); });
    expect(held).toMatchObject({ deliverAt: at('12:00') });
  });

  it('a run after one that spoke sees its message in told-today while the outbox holds it for the end of quiet hours', async () => {
    await beating('told-pending', async ({ alarmAt, beat, book }) => {
      await alarmAt(at('05:00'));
      const [armed] = beat();
      await book().move(armed!.id, at('06:00'), 'model');
      await alarmAt(at('06:00'));
      model.end = JSON.stringify({ outcome: 'nothing_to_send', reason: 'already said' });
      await book().arm({ id: 'follow_up:later:0', kind: 'follow_up', due_at: at('06:30'), note: 'Look at the deck again.', set_by: 'model' });
      await alarmAt(at('06:30'));
      const later = model.requests.filter(text => text.includes('This run: Look at the deck again.'));
      expect(later).toHaveLength(1);
      expect(later[0]).toContain('said on the outbox, not delivered yet: (waits for the end of the owner\'s quiet hours) Morning. The deck is due at noon.');
    }, state => { loopBook(state.storage.sql, { newId: () => 'q', now: Date.now }).setProactivity({ quiet_start: '04:00', quiet_end: '12:00', volume: 'high' }); });
  });

  it('rows due at the same minute run as one run that reads each note and settles each row', async () => {
    await beating('one-moment', async ({ alarmAt, book }) => {
      await alarmAt(at('05:00'));
      for (const [id, note] of [['follow_up:a:0', 'Check whether the deck went out.'], ['follow_up:b:0', 'Ask about the venue.']] as const) await book().arm({ id, kind: 'follow_up', due_at: at('06:00'), note, set_by: 'model' });
      await alarmAt(at('06:00'));
      const runs = model.requests.filter(text => text.includes('This run: Check whether the deck went out.') || text.includes('This run: Ask about the venue.'));
      // Each run here ends on its first call, so one request is one run.
      expect(runs).toHaveLength(1);
      expect(runs[0]).toContain('Also due now, in this run: Ask about the venue.');
      expect(['follow_up:a:0', 'follow_up:b:0'].map(id => book().get(id)?.status)).toEqual(['done', 'done']);
    });
  });

  it('past the month\'s spend line the beat still runs, on the small model, and the next beat is armed', async () => {
    await beating('beat-spend', async ({ alarmAt, beat, book }) => {
      await alarmAt(at('05:00'));
      const [armed] = beat();
      await book().move(armed!.id, at('06:00'), 'model');
      await alarmAt(at('06:00'));
      expect(beatRuns().map(text => (JSON.parse(text) as { request: { model: string } }).request.model)).toEqual([OWNER_MODELS[OPENAI_PROVIDER].auxiliary]);
      expect(book().get(armed!.id)).toMatchObject({ status: 'done' });
      expect(beat()).toEqual([expect.objectContaining({ due_at: at('12:00') })]);
    }, state => {
      state.storage.kv.put('owner_principal_ref', `prn_${OWNER_ID.replaceAll('-', '')}`);
      state.storage.kv.put(COST_MONTH_KEY, { month: DAY.slice(0, 7), usd: 60 });
    });
  });
});

// The app's Patrol reads the owner's activity list: every run of the brain is one row there, with when it started and ended and
// how it settled in the host's own words.
describe('the Patrol through the app route', () => {
  it('lists a follow-up, the Brief and a heartbeat, newest first, each with its start, end and how it settled', async () => {
    type Run = { kind: string; status: string; summary: string | null; started: string; ended: string | null };
    const runs = await beating('patrol-runs', async ({ alarmAt, book, owner }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
      await alarmAt(at('05:00'));
      await alarmAt(at('07:30'));
      await alarmAt(at('09:30'));
      const response = await owner.fetch(new Request('https://telegram-owner/app/v1/controls?view=activity', { headers: { 'x-waldo-do-name': 'patrol-runs', 'x-waldo-app-session-hash': 'a'.repeat(64) } }));
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: { runs: Run[] } }).data.runs;
    });
    const loopRuns = runs.filter(run => run.kind === 'loop' || run.kind === 'heartbeat');
    expect(loopRuns.map(run => [run.kind, run.status, run.summary])).toEqual([
      ['heartbeat', 'completed', 'Heartbeat: told the owner'],
      ['loop', 'completed', 'Brief: told the owner'],
      ['loop', 'completed', 'Follow-up: told the owner'],
    ]);
    expect(loopRuns.every(run => run.started !== '' && run.ended !== null)).toBe(true);
  });
});

// The owner opening the app wakes Waldo within seconds; the run sees what's ahead, what exists and the open itself, writes the
// Home card, the open app is asked to re-read Home, and the app's read of the card returns the new text. Quiet hours and the
// Brief turned off hold nothing here: a card on Home is not a message.
describe('the owner opens the app', () => {
  // A facts run and Waldo's own timers carry their own moment, so a zone the phone has not confirmed yet holds neither.
  it.each([['confirmed', true], ['not confirmed yet', false]] as const)('a run starts within seconds, writes the Home card, asks the app to re-read Home, and the card reads back (zone %s)', async (_zone, confirmed) => {
    const { PRESENT_WAKE_MS } = await import('../src/channels/device-signals');
    const { schedulePreferences } = await import('../src/channels/schedule-preferences');
    const pushes: { data?: { topics?: string[] } }[] = [];
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/rest/v1/rpc/app_push_targets')) return Response.json([{ installation_id: '0f1e2d3c-4b5a-4968-8776-655443322110', device_epoch: 1, token: 'ExponentPushToken[synthetic-fixture-token]' }]);
      if (url === 'https://exp.host/--/api/v2/push/send') { pushes.push(...[JSON.parse(String(init?.body))].flat()); return Response.json({ data: [{ status: 'ok', id: 'ticket-1' }] }); }
      return base(input, init);
    });
    const name = `app-open-home-${confirmed}`, headers = { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64) };
    const text = 'Deck due at noon. You slept short, so the 14:00 run can move.';
    const result = await beating(name, async ({ alarmAt, book, owner, state }) => {
      await alarmAt(at('05:00'));
      model.requests = []; model.toolFirst = true; model.toolName = 'write_home_card'; model.toolArgs = JSON.stringify({ text });
      model.end = JSON.stringify({ outcome: 'nothing_to_send', reason: 'the card says it' });
      vi.setSystemTime(at('06:00'));
      const opened = await owner.fetch(new Request('https://telegram-owner/app/v1/device/app-open', { method: 'POST', headers,
        body: JSON.stringify({ request_id: 'open-0001', device_id: '0f8fad5b-d9cb-469f-a165-70867728950e', screen: 'home', observed_at: new Date(at('06:00')).toISOString() }) }));
      expect(await opened.json()).toMatchObject({ status: 'accepted' });
      await new Promise(resolve => setTimeout(resolve, 0));
      const [facts] = book().upcoming().filter(job => job.kind === 'facts');
      expect(facts?.due_at).toBeLessThanOrEqual(at('06:00') + PRESENT_WAKE_MS);
      await alarmAt(facts!.due_at!);
      const card = await owner.fetch(new Request('https://telegram-owner/app/v1/home-card', { headers }));
      const tool = state.storage.sql.exec<{ ok: number }>("SELECT ok FROM trace_log WHERE hop = 'tool_write_home_card'").toArray();
      return { card: await card.json(), run: model.requests.find(sent => sent.includes('This run:')) ?? '', tool, done: book().get(facts!.id) };
    }, state => {
      loopBook(state.storage.sql, { newId: () => 'q', now: Date.now }).setProactivity({ quiet_start: '04:00', quiet_end: '12:00', volume: 'high' });
      schedulePreferences(state.storage.sql, loopBook(state.storage.sql, { newId: () => crypto.randomUUID(), now: Date.now })).set('daily_brief', false);
      state.storage.kv.put('timezone_confirmed', confirmed);
    }, { EXPO_ACCESS_TOKEN: 'synthetic-expo-token' });
    expect(result.done).toMatchObject({ status: 'done' });
    expect(result.run).toContain('Owner opened the app on home');
    expect(result.run).toContain('What\'s ahead');
    expect(result.run).toContain('What exists');
    expect(result.card).toMatchObject({ state: 'written', text, day: DAY });
    expect(pushes.some(push => push.data?.topics?.includes('today'))).toBe(true);
  });
});

// A zone nobody has confirmed is still the best one known: the day runs on it, and each run is told it is unconfirmed, so
// Waldo can judge whether to ask.
describe('an app owner whose zone is not confirmed yet', () => {
  it.each([['not confirmed yet', false], ['confirmed', true]] as const)('gets the Brief, Check-in, Close, beat and overnight memory pass on the best-known zone, told whether it is confirmed (zone %s)', async (_zone, confirmed) => {
    const { ZONE_UNCONFIRMED } = await import('../src/prompt/messaging-behavior');
    const { NIGHTLY_ID } = await import('../src/channels/episodes');
    await beating(`zone-unconfirmed-${confirmed}`, async ({ alarmAt, book, beat, state }) => {
      await alarmAt(at('05:00'));
      expect(new Scheduler(state.storage.sql, state.storage, productionDeps()).read(NIGHTLY_ID)).toMatchObject({ status: 'armed' });
      expect(book().get(`baseline:brief:${DAY}`)).toMatchObject({ status: 'armed', due_at: at('07:30') });
      expect(book().get(`baseline:check_in:${DAY}`)).toMatchObject({ status: 'armed', due_at: at('13:00') });
      expect(beat()).toHaveLength(1);
      model.requests = [];
      await alarmAt(at('07:30'));
      const [brief] = model.requests.filter(sent => sent.includes('This run: The Brief, at its usual time'));
      expect(brief).toContain('(UTC)');
      expect(brief!.includes(ZONE_UNCONFIRMED)).toBe(!confirmed);
    }, state => state.storage.kv.put('timezone_confirmed', confirmed));
  });
});

// The owner's zone changes (they travelled, or the phone confirmed it): the baseline rows not yet run keep their wall-clock
// times in the new zone on the next pass, whichever writer changed the zone, and no day gets a second Brief.
describe('the owner\'s zone changes', () => {
  it('moves the unrun Brief, Check-in and Close to the new zone\'s wall clock; a slot already past there is skipped', async () => {
    await beating('zone-moves', async ({ alarmAt, book, state }) => {
      await alarmAt(at('05:00'));
      expect(book().get(`baseline:check_in:${DAY}`)).toMatchObject({ status: 'armed', due_at: at('13:00') });
      state.storage.kv.put('timezone', 'Asia/Kolkata');
      await alarmAt(at('05:01'));
      const next = '2031-03-13';
      expect(book().get(`baseline:brief:${DAY}`)).toMatchObject({ status: 'skipped' });
      expect(book().get(`baseline:check_in:${DAY}`)).toMatchObject({ status: 'armed', due_at: Date.parse(`${DAY}T07:30:00Z`) });
      expect(book().get(`baseline:close:${DAY}`)).toMatchObject({ status: 'armed', due_at: Date.parse(`${DAY}T15:30:00Z`) });
      expect(book().get(`baseline:brief:${next}`)).toMatchObject({ status: 'armed', due_at: Date.parse(`${next}T02:00:00Z`) });
      const briefs = book().armedWith('baseline:brief:');
      expect(briefs).toEqual([`baseline:brief:${next}`]);
      // A row Waldo moved itself stays where Waldo put it.
      await book().move(`baseline:close:${next}`, at('23:00'), 'model');
      state.storage.kv.put('timezone', 'UTC');
      await alarmAt(at('05:02'));
      expect(book().get(`baseline:close:${next}`)).toMatchObject({ due_at: at('23:00') });
      expect(book().get(`baseline:check_in:${DAY}`)).toMatchObject({ status: 'armed', due_at: at('13:00') });
    });
  });
});

// What the owner and Waldo said since the last run reaches the next run as facts, whole, with every other new fact: never a
// tool's output, never dropped, and a forget reaches them.
describe('the chat since the last run', () => {
  const say = async (owner: InstanceType<typeof OwnerDO>, state: DurableObjectState, name: string, text: string, n: number) => {
    const posted = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST',
      headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `client-${name}-${n}`, text }) }));
    expect(posted.status).toBe(202);
    const { message_id: message } = await posted.json() as { message_id: string };
    await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
  };
  const chatFacts = (state: DurableObjectState) => state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE kind = 'chat' ORDER BY seq").toArray().map(row => JSON.parse(row.body) as { owner: string; waldo: string; surface: string; refs: string[] });
  const loopRuns = () => model.requests.filter(request => request.includes('This run: Look again'));

  it('an owner writes, and the next run is told what they said and what Waldo answered, without starting a run of its own', async () => {
    await beating('chat-fact-words', async ({ alarmAt, book, owner, state }) => {
      vi.setSystemTime(at('05:00'));
      model.reply = 'The deck went out at nine.';
      await say(owner, state, 'chat-fact-words', 'Did the deck go out to Priya Marsh?', 1);
      expect(chatFacts(state)).toEqual([{ kind: 'chat', surface: 'app', owner: 'Did the deck go out to Priya Marsh?', waldo: 'The deck went out at nine.', refs: [expect.any(String), expect.any(String)] }]);
      expect(book().armedWith('facts:')).toEqual([]);
      model.requests = [];
      await book().arm({ id: 'defer:later', kind: 'defer', due_at: at('06:00') - 1_000, note: 'Look again at the deck.', set_by: 'model' });
      await alarmAt(at('06:00'));
      expect(loopRuns()[0]).toContain('Did the deck go out to Priya Marsh?');
      expect(loopRuns()[0]).toContain('The deck went out at nine.');
      // The run's own message goes out and answers nobody: it writes no chat fact.
      expect(state.storage.sql.exec<{ hop: string; note: string | null }>("SELECT hop, note FROM trace_log WHERE hop IN ('one_loop', 'outbox_delivery')").toArray().map(row => row.hop)).toEqual(['one_loop', 'outbox_delivery']);
      expect(chatFacts(state)).toHaveLength(1);
    });
  });

  it('a turn that read health keeps what the tool returned out of the fact', async () => {
    await beating('chat-fact-health', async ({ owner, state }) => {
      vi.setSystemTime(at('05:00'));
      model.chatTool = 'get_health'; model.reply = 'You slept well.';
      await say(owner, state, 'chat-fact-health', 'How did I sleep?', 1);
      expect(model.toolOutputs.length).toBeGreaterThan(0);
      const [fact] = chatFacts(state);
      expect(fact).toMatchObject({ owner: 'How did I sleep?', waldo: 'You slept well.' });
      for (const output of model.toolOutputs) expect(JSON.stringify(fact)).not.toContain(output);
    });
  });

  it('ten turns between runs all reach the runs after, paged with the other facts and never dropped', async () => {
    const { inboxStore } = await import('../src/inbox/store');
    await beating('chat-fact-paged', async ({ alarmAt, book, owner, state }) => {
      vi.setSystemTime(at('05:00'));
      const inbox = inboxStore(state.storage.sql, Date.now);
      for (let n = 0; n < 45; n += 1) inbox.append({ dedupe_key: `weather:seed:${n}`, occurred_at: at('05:00'), body: { kind: 'weather', place: 'Pune', summary: `clear ${n}`, for_hour: `${DAY}T${String(n % 24).padStart(2, '0')}:00` } });
      for (let n = 1; n <= 10; n += 1) { model.reply = `Answer ${n}.`; await say(owner, state, 'chat-fact-paged', `Question number ${n}?`, n); }
      expect(chatFacts(state)).toHaveLength(10);
      model.requests = [];
      model.judge = () => JSON.stringify(nothingToSend('read'));
      await book().arm({ id: 'defer:first', kind: 'defer', due_at: at('06:00') - 1_000, note: 'Look again at the deck.', set_by: 'model' });
      await alarmAt(at('06:00'));
      await book().arm({ id: 'defer:second', kind: 'defer', due_at: at('07:00') - 1_000, note: 'Look again at the deck.', set_by: 'model' });
      await alarmAt(at('07:00'));
      const seen = loopRuns().join('\n');
      expect(loopRuns()[0]).toContain('more facts wait');
      for (let n = 1; n <= 10; n += 1) expect(seen).toContain(`Question number ${n}?`);
    });
  });
});

// The owner's own turn sees every fact no run has read yet, as a run would; the loop stays the only reader that moves past them,
// and still reads each one, marked with when the owner's turn showed it.
describe("the owner's turn and the facts no run has read", () => {
  const say = async (owner: InstanceType<typeof OwnerDO>, state: DurableObjectState, name: string, text: string, n: number) => {
    const posted = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST',
      headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `client-${name}-${n}`, text }) }));
    expect(posted.status).toBe(202);
    const { message_id: message } = await posted.json() as { message_id: string };
    await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
  };
  const MAIL = "Mail to the owner's Waldo address from sam@example.com";
  const ownerTurns = () => model.requests.filter(request => !request.includes('This run:') && !request.includes('"response_format"'));
  const loopRuns = () => model.requests.filter(request => request.includes('This run:'));
  // Mail lands, and the owner writes before the facts run that mail placed.
  const mailThenOwner = async (name: string, h: Parameters<Parameters<typeof beating>[1]>[0]) => {
    const { inboundEmailFact } = await import('../src/ingress/email');
    vi.setSystemTime(at('05:00'));
    expect(await h.owner.appendFacts([inboundEmailFact({ handle: 'waldo', rowId: `mail-${name}`, from: 'sam@example.com', admittedAt: at('05:00') })])).toBe(1);
    expect(h.book().armedWith('facts:')).toHaveLength(1);
    await say(h.owner, h.state, name, 'Anything I should answer before lunch?', 1);
    expect(loopRuns()).toEqual([]);
  };

  it('mail that came in before the owner wrote is in their turn, before any run reads it', async () => {
    await beating('pending-in-owner-turn', async h => {
      await mailThenOwner('pending-in-owner-turn', h);
      expect(ownerTurns().length).toBeGreaterThan(0);
      for (const turn of ownerTurns()) expect(turn).toContain(MAIL);
    });
  });

  it('a second owner message shows what came in since the first, not the same fact again', async () => {
    const { inboundEmailFact } = await import('../src/ingress/email');
    await beating('pending-shown-once', async h => {
      await mailThenOwner('pending-shown-once', h);
      model.requests = [];
      vi.setSystemTime(at('05:02'));
      expect(await h.owner.appendFacts([inboundEmailFact({ handle: 'waldo', rowId: 'mail-pending-second', from: 'kim@example.com', admittedAt: at('05:02') })])).toBe(1);
      await say(h.owner, h.state, 'pending-shown-once', 'And after lunch?', 2);
      expect(ownerTurns().length).toBeGreaterThan(0);
      for (const turn of ownerTurns()) { expect(turn).toContain("Mail to the owner's Waldo address from kim@example.com"); expect(turn).not.toContain(MAIL); }
    });
  });

  it("the facts run still reads the mail, marked with when the owner's turn showed it", async () => {
    await beating('pending-run-marks', async h => {
      await mailThenOwner('pending-run-marks', h);
      model.requests = [];
      model.judge = () => JSON.stringify(nothingToSend('read'));
      await h.alarmAt(at('06:00'));
      expect(loopRuns().length).toBeGreaterThan(0);
      expect(loopRuns()[0]).toContain(MAIL);
      expect(loopRuns()[0]).toMatch(/shown in the owner's turn at \w{3} 05:00/);
      expect(h.book().armedWith('facts:')).toEqual([]);
    });
  });
});

// An owner whose account the directory keeps active but whom no surface reaches (no app binding, chat or message channel):
// Waldo still thinks. The run happens, is told so, writes what it writes, and what it would say waits for a surface.
describe('an owner no surface reaches', () => {
  const NOTE = 'Check whether the deck went out.';
  const directoryAnswers = (answer: () => 'active' | 'revoked' | 'outage', asked: string[]) => {
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/rest/v1/rpc/owner_runtime_authority')) {
        asked.push('owner_runtime_authority');
        if (answer() === 'outage') throw new Error('directory unavailable');
        if (answer() === 'revoked') return Response.json(null);
      }
      return base(input, init);
    });
  };
  const unbound = (state: DurableObjectState) => { state.storage.kv.delete('app_subject'); };
  const runs = () => model.requests.filter(sent => sent.includes(`This run: ${NOTE}`) || sent.includes('This run: Look again'));
  const settled = (state: DurableObjectState) => state.storage.sql.exec<{ note: string }>("SELECT note FROM trace_log WHERE hop = 'one_loop' ORDER BY rowid").toArray().map(row => row.note);

  it('runs, is told no surface reaches the owner, writes the Home card and keeps its message; once the app binds, the next run sees the message and sends it', async () => {
    const { homeCardBook } = await import('../src/channels/home-card');
    const { untoldBook } = await import('../src/tasks/loop-run');
    const { UNREACHED } = await import('../src/tasks/one-loop');
    const asked: string[] = [];
    directoryAnswers(() => 'active', asked);
    const card = 'Deck due at noon.';
    await beating('unreached-runs', async ({ alarmAt, book, owner, state }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: NOTE, set_by: 'model' });
      model.toolFirst = true; model.toolName = 'write_home_card'; model.toolArgs = JSON.stringify({ text: card });
      await alarmAt(at('05:00'));
      expect(asked).toContain('owner_runtime_authority');
      expect(settled(state)).toEqual(['held_unreached']);
      expect(runs()[0]).toContain(UNREACHED);
      expect(homeCardBook(state.storage.sql).read()).toMatchObject({ text: card });
      // The app's first open reads the card the run wrote.
      const read = await owner.fetch(new Request('https://telegram-owner/app/v1/home-card', { headers: { 'x-waldo-do-name': 'unreached-runs', 'x-waldo-app-session-hash': 'a'.repeat(64) } }));
      expect(await read.json()).toMatchObject({ state: 'written', text: card, day: DAY });
      expect(book().get('follow_up:seed:0')).toMatchObject({ status: 'done', reason: expect.stringContaining('surface') });
      expect(untoldBook(state.storage.sql, 'wake_unreached').read().map(row => row.line)).toEqual([`Written ${DAY}T05:00 (UTC), Waldo's own message:\nMorning. The deck is due at noon.`]);
      expect(state.storage.kv.get<unknown[]>('telegram_final_outbox_v1') ?? []).toEqual([]);

      state.storage.kv.put('app_subject', String(appSubjectFor('unreached-runs')));
      model.requests = []; model.toolFirst = false;
      await book().arm({ id: 'defer:later', kind: 'defer', due_at: at('06:00') - 1_000, note: 'Look again at the deck.', set_by: 'model' });
      await alarmAt(at('06:00'));
      expect(settled(state)).toEqual(['held_unreached', 'speak']);
      expect(runs()[0]).toContain('While no surface reached the owner these were kept');
      expect(runs()[0]).toContain('Morning. The deck is due at noon.');
      expect(runs()[0]).toContain(`Written ${DAY}T05:00 (UTC)`);
      expect(untoldBook(state.storage.sql, 'wake_unreached').read()).toEqual([]);
      expect((state.storage.kv.get<{ id: string }[]>('telegram_final_outbox_v1') ?? []).map(record => record.id)).toContain('loop:defer:later');
    }, unbound);
  });

  // Once a surface returns, the owner's own message sees what was kept. Its reply going out settles what it was shown, so the
  // next run of Waldo's own is not shown it again; a turn that fails leaves it kept, and that run still has it to send.
  it.each([
    ['is answered, so the kept message is settled and the next run does not repeat it', 'I could not reach you this morning: the deck is due at noon.', 0],
    ['fails, so the kept message stays and the next run surfaces it', null, 1],
  ] as const)('a turn once a surface returns sees the kept message and %s', async (_case, reply, sent) => {
    const { untoldBook } = await import('../src/tasks/loop-run');
    const name = `unreached-turn-${sent}`;
    directoryAnswers(() => 'active', []);
    await beating(name, async ({ alarmAt, book, owner, state }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: NOTE, set_by: 'model' });
      await alarmAt(at('05:00'));
      expect(settled(state)).toEqual(['held_unreached']);

      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      model.requests = []; model.chatFails = reply === null; model.reply = reply ?? '';
      const posted = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST',
        headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `client-${name}`, text: 'Anything from earlier?' }) }));
      expect(posted.status).toBe(202);
      const { message_id: message } = await posted.json() as { message_id: string };
      await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${message}`)?.state).toMatch(/^(completed|interrupted)$/), { timeout: 10_000, interval: 20 });
      const turn = model.requests.find(request => request.includes('Anything from earlier?')) ?? '';
      expect(turn).toContain(`Written ${DAY}T05:00 (UTC), Waldo's own message:`);
      expect(turn).toContain('Morning. The deck is due at noon.');
      expect(untoldBook(state.storage.sql, 'wake_unreached').read()).toHaveLength(sent);

      model.requests = []; model.chatFails = false;
      model.judge = request => request.includes('While no surface reached the owner these were kept') ? SPEAK : JSON.stringify(nothingToSend('nothing new'));
      await book().arm({ id: 'defer:later', kind: 'defer', due_at: at('06:00') - 1_000, note: 'Look again at the deck.', set_by: 'model' });
      await alarmAt(at('06:00'));
      expect(settled(state)).toEqual(['held_unreached', sent ? 'speak' : 'silent']);
      expect(untoldBook(state.storage.sql, 'wake_unreached').read()).toEqual([]);
      expect((state.storage.kv.get<{ id: string }[]>('telegram_final_outbox_v1') ?? []).some(record => record.id === 'loop:defer:later')).toBe(sent === 1);
    }, unbound);
  });

  it('past the month\'s spend line the run still thinks, on the small model', async () => {
    directoryAnswers(() => 'active', []);
    await beating('unreached-spend', async ({ alarmAt, book }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: NOTE, set_by: 'model' });
      await alarmAt(at('05:00'));
      expect(runs().map(text => (JSON.parse(text) as { request: { model: string } }).request.model)).toEqual([OWNER_MODELS[OPENAI_PROVIDER].auxiliary]);
      expect(book().get('follow_up:seed:0')).toMatchObject({ status: 'done' });
    }, state => {
      unbound(state);
      state.storage.kv.put('owner_principal_ref', `prn_${OWNER_ID.replaceAll('-', '')}`);
      state.storage.kv.put(COST_MONTH_KEY, { month: DAY.slice(0, 7), usd: 60 });
    });
  });

  it('a closed account runs nothing and asks again only on the next wake', async () => {
    directoryAnswers(() => 'revoked', []);
    await beating('unreached-revoked', async ({ alarmAt, book }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: NOTE, set_by: 'model' });
      await alarmAt(at('05:00'));
      expect(model.requests).toEqual([]);
      expect(book().get('follow_up:seed:0')).toMatchObject({ status: 'armed' });
    }, unbound);
  });

  it('a directory that cannot answer holds the pass a minute, and the run happens once it answers', async () => {
    let answer: 'active' | 'outage' = 'outage';
    directoryAnswers(() => answer, []);
    await beating('unreached-retry', async ({ alarmAt, book, owner, state }) => {
      await book().arm({ id: 'follow_up:seed:0', kind: 'follow_up', due_at: at('05:00') - 1_000, note: NOTE, set_by: 'model' });
      vi.setSystemTime(at('05:00'));
      await state.storage.deleteAlarm(); await owner.alarm();
      expect(model.requests).toEqual([]);
      expect(book().get('follow_up:seed:0')).toMatchObject({ status: 'armed' });
      const retry = await state.storage.getAlarm();
      expect(retry! - at('05:00')).toBeGreaterThanOrEqual(30_000);
      expect(retry! - at('05:00')).toBeLessThanOrEqual(60_000);
      answer = 'active';
      await alarmAt(retry!);
      expect(settled(state)).toEqual(['held_unreached']);
      expect(book().get('follow_up:seed:0')).toMatchObject({ status: 'done' });
    }, unbound);
  });
});

// A run Waldo starts keeps what it learns: it revises or re-dates its own notes (the old one stays as history) and keeps its
// health reads, numbers included. What the owner stated is theirs, and a run's read never replaces it.
describe('what a run Waldo started remembers', () => {
  const claimsOf = (name: string) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => claimStore(state.storage.sql).allClaims());
  const seeded = (origin: 'agent' | 'owner') => (state: DurableObjectState) => {
    claimStore(state.storage.sql).add({ kind: 'fact', text: 'The deck review is on Thursday.', source: origin === 'owner' ? 'stated' : 'inferred', evidence: 'the deck review is Thursday', origin, source_ref: origin === 'owner' ? 'owner, m1' : 'waldo run, loop:1' }, new Date(NOW - 86_400_000).toISOString());
  };
  // A loop run reads the inbox, so its note is kept as learned from outside content (untrusted) or as its own (agent): never the owner's.
  const WALDOS_READ = expect.stringMatching(/^(agent|untrusted)$/);
  const revise = (id: number) => JSON.stringify({ kind: 'fact', text: 'The deck review moved to Friday.', evidence_quote: 'Calendar: Deck review, Friday 11:00', replaces_id: id });

  it('revises its own note, and the note it replaced stays as history', async () => {
    model.toolFirst = true; model.toolName = 'remember'; model.toolArgs = revise(1);
    await drive('one-loop-remember-own', false, false, false, seeded('agent'));
    expect(model.toolOutputs.join('\n')).toContain('corrected');
    const claims = await claimsOf('one-loop-remember-own');
    expect(claims.find(claim => claim.status === 'active')).toMatchObject({ text: 'The deck review moved to Friday.', origin: WALDOS_READ, supersedes_id: 1 });
    expect(claims.find(claim => claim.id === 1)).toMatchObject({ text: 'The deck review is on Thursday.', status: 'superseded' });
  });

  it('leaves what the owner stated as it is, and is told to ask them', async () => {
    model.toolFirst = true; model.toolName = 'remember'; model.toolArgs = revise(1);
    await drive('one-loop-remember-owner', false, false, false, seeded('owner'));
    expect(model.toolOutputs.join('\n')).toMatch(/ask the owner/i);
    expect(await claimsOf('one-loop-remember-owner')).toMatchObject([{ id: 1, text: 'The deck review is on Thursday.', origin: 'owner', status: 'active' }]);
  });

  it('keeps a health read with its number as its own note', async () => {
    model.toolFirst = true; model.toolName = 'remember';
    model.toolArgs = JSON.stringify({ kind: 'health', text: 'Resting heart rate held near 58 bpm this week.', evidence_quote: 'health read, 7-day resting HR' });
    await drive('one-loop-remember-health', false, false, false);
    expect(await claimsOf('one-loop-remember-health')).toMatchObject([{ kind: 'health', text: 'Resting heart rate held near 58 bpm this week.', origin: WALDOS_READ, source: 'inferred' }]);
  });
});

// A pushed calendar change names its account by connection id (Weight keys an event's versions on it). Its read hint names
// the account the way query_calendar takes it, by address, so the read the run is pointed at is one the tool accepts.
describe('a calendar change from a push', () => {
  it('points the run at a query_calendar read the tool accepts: the account by its address', async () => {
    const { inboxStore } = await import('../src/inbox/store');
    const { calendarFactInput } = await import('../src/inbox/calendar');
    const { queryCalendarArgsSchema } = await import('@waldo/contracts');
    await drive('one-loop-calendar-hint', false, true, false, state => {
      inboxStore(state.storage.sql, Date.now).append(calendarFactInput('g-1', 'primary', { id: 'ev1', etag: '"1"', status: 'confirmed', title: 'Physio', start: `${DAY}T10:00:00Z`, end: `${DAY}T11:00:00Z`, all_day: false, created: '' }));
    });
    const run = model.requests.find(text => text.includes('This run: Check whether the deck went out.'))!;
    const hint = /read with query_calendar (\{.*?\}), ref/.exec(JSON.parse(run).request.messages.map((m: { content: unknown }) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n'))?.[1];
    expect(hint).toBeDefined();
    expect(JSON.parse(hint!)).toMatchObject({ account: 'owner@example.test', calendar_id: 'primary' });
    expect(queryCalendarArgsSchema.safeParse(JSON.parse(hint!)).success).toBe(true);
  });
});
