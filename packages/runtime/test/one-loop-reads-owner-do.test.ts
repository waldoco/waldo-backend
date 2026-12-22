import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { GOOGLE_CONSENT_SCOPES } from '../src/connectors/google';
import { traceBook } from '../src/channels/harness';
import { inboxStore } from '../src/inbox/store';
import { loopBook } from '../src/channels/loops';
import { homeCardBook } from '../src/channels/home-card';
import { KNOW_THE_OWNER } from '../src/onboarding/know-the-owner';
import { memoryFiles } from '../src/memory/memory-files';
import { reminderBook } from '../src/channels/reminders';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { INBOX_PAGE } from '../src/tasks/one-loop';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { endRunCall, nothingToSend, sends } from './helpers/run-end';
import { presenceAuthority } from './helpers/directory-presence';

// What a loop run on the real owner object reads. A run that reads past its page with whats_new_since moves the inbox cursor
// over what it read: the tool sees the run's own scope, so the next run is not shown those facts again and no facts run is
// armed for them. Every inventory line points at where the thing is read: the open loops in the run, reminders by their tool.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    const reply = (call?: Call) => ({ ok: true as const, data: { model: request.request.model, text: call ? '' : 'Done.', ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply();
    model.requests.push(sent);
    const offered = (name: string) => request.request.tools?.some(tool => tool.name === name) === true;
    const head = sent.includes('This run:') ? model.script[0] : undefined;
    // A tool the run does not start with is called through use_tool, as the model reaches it.
    const call = !head ? undefined : offered(head.name) ? head : offered('use_tool') ? { name: 'use_tool', arguments: JSON.stringify({ name: head.name, arguments: JSON.parse(head.arguments) }) } : undefined;
    if (call) model.script.shift();
    return reply(call);
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '8c2f4e91-3a6d-4b07-9e15-6d0a2b7c4f38';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T09:00:00Z`);
const BACKLOG = INBOX_PAGE + 3;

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
    if (fn === 'owner_heartbeat') return Response.json(true);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// A backlog one page and three facts long, and one due facts run over it; returns where the cursor stands after the run and
// how many facts runs are armed for what is left.
const run = (name: string, script: readonly Call[], seed: (state: DurableObjectState) => Promise<void> = async () => undefined, vars: Readonly<Record<string, string>> = {}, after: (state: DurableObjectState) => void = () => undefined) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  model.script = [...script];
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  await seed(state);
  const inbox = inboxStore(state.storage.sql, Date.now);
  for (let i = 1; i <= BACKLOG; i += 1) inbox.append({ dedupe_key: `location:${i}`, occurred_at: NOW - 60_000 + i, body: { kind: 'location', place: `Place ${i}`, change: 'arrived' } });
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  const jobs = loopJobs(state.storage.sql, scheduler, Date.now);
  await jobs.arm({ id: 'facts:seed', kind: 'facts', due_at: NOW - 1_000, note: 'New facts arrived since the last run. Read them and decide.', set_by: 'baseline' });
  const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, ...vars });
  try {
    await state.storage.deleteAlarm();
    await owner.alarm();
    after(state);
    return {
      cursor: state.storage.sql.exec<{ inbox_cursor: string | null }>('SELECT inbox_cursor FROM loop_runs WHERE slot = 1').one().inbox_cursor,
      factsRuns: jobs.upcoming().filter(job => job.kind === 'facts').length,
      left: model.script.length,
    };
  } finally { await state.storage.deleteAlarm(); }
});

describe('the loop cursor on the owner object', () => {
  it('a run that reads the rest of its backlog with whats_new_since leaves the cursor at the last fact and arms no facts run', async () => {
    const result = await run('cursor-read-to-end', [{ name: 'whats_new_since', arguments: JSON.stringify({ cursor: INBOX_PAGE }) }, endRunCall(nothingToSend('read every fact'))]);
    expect(result.left).toBe(0);
    expect(model.requests.join('\n')).toContain(`Place ${BACKLOG}`);
    expect(result.cursor).toBe(String(BACKLOG));
    expect(result.factsRuns).toBe(0);
  });

  it('a run that reads only its page leaves the cursor at the page end, and the rest is a facts run of its own', async () => {
    const result = await run('cursor-page-only', [endRunCall(nothingToSend('nothing on this page'))]);
    expect(result.left).toBe(0);
    expect(result.cursor).toBe(String(INBOX_PAGE));
    expect(result.factsRuns).toBe(1);
  });
});

describe('the owner opening the app', () => {
  it('reaches the run as a fact, and the run can make Home current with write_home_card', async () => {
    const opened = async (state: DurableObjectState) => {
      inboxStore(state.storage.sql, Date.now).append({ dedupe_key: 'open:app-1', occurred_at: NOW - 30_000, body: { kind: 'app_open', device_id: 'phone-1', screen: 'home' } });
    };
    let card: string | undefined;
    const result = await run('app-open-home', [{ name: 'write_home_card', arguments: JSON.stringify({ text: 'Your 11:00 moved to 2pm. Lunch is free.' }) }, endRunCall(nothingToSend('Home is current'))], opened, {},
      (state) => { card = homeCardBook(state.storage.sql).read()?.text; });
    expect(result.left).toBe(0);
    expect(model.requests.find(sent => sent.includes('This run:')) ?? '').toContain('Owner opened the app on home');
    expect(card).toBe('Your 11:00 moved to 2pm. Lunch is free.');
  });
});

describe('what a loop run is pointed at for loops and reminders', () => {
  it('an open loop is in the run itself, and a reminder comes back from the tool its inventory line names', async () => {
    const seed = async (state: DurableObjectState) => {
      loopBook(state.storage.sql, { newId: () => 'l1', now: Date.now }).open({ title: 'Renew the passport', due: null });
      await reminderBook(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), { timezone: 'UTC', now: () => new Date(Date.now()) }, () => 'r1')
        .set({ note: 'Water the ferns', at: `${DAY}T18:00`, repeat: 'none' }, { outside: false, asked: true });
    };
    const result = await run('loops-and-reminders', [{ name: 'list_reminders', arguments: '{}' }, endRunCall(nothingToSend('nothing due'))], seed);
    expect(result.left).toBe(0);
    const loopRun = model.requests.find(sent => sent.includes('This run:')) ?? '';
    expect(loopRun).toContain('Open loops Waldo is on for the owner');
    expect(loopRun).toContain('Renew the passport');
    expect(loopRun).toContain('reminders and routines (1): list_reminders');
    expect(loopRun).toContain('- open loops: listed in this run');
    expect(model.requests.at(-1)).toContain('Water the ferns');
  });
});

// One catalogue (ADR-0089): a loop run Waldo starts is shown what every run is, the core tools with find_tools and use_tool,
// and searches the owner's mail in depth like any other run. What it may do is checked per call.
describe('the tools a loop run reaches', () => {
  it('a loop run finds tools and searches the owner\'s mail', async () => {
    const google = async (state: DurableObjectState) => {
      await state.storage.put('origin', 'https://fixture.invalid');
      await state.storage.put('google:accounts', [{ id: 'conn-1', email: 'owner@example.test', refresh_token: 'synthetic-offline-only', scopes: [...GOOGLE_CONSENT_SCOPES] }]);
    };
    const result = await run('loop-one-catalogue', [
      { name: 'find_tools', arguments: JSON.stringify({ names: ['search_communication'] }) },
      { name: 'search_communication', arguments: JSON.stringify({ query: 'from:studio newer_than:30d' }) },
      endRunCall(nothingToSend('read the mail')),
    ], google, { WALDO_TOOL_LOADER: 'harness' });
    expect(result.left).toBe(0);
    const loopRun = model.requests.filter(sent => sent.includes('This run:'));
    const offered = (sent: string, name: string) => (JSON.parse(sent) as { request: { tools?: { name: string }[] } }).request.tools?.some(tool => tool.name === name) === true;
    expect(offered(loopRun[0]!, 'find_tools')).toBe(true);
    // Each call reached its handler: neither is refused as unknown, not offered, or barred from this run.
    expect(loopRun.join('\n')).not.toMatch(/unknown_tool|not offered|run_refused/);
  });
});

// Quiet hours are the owner's say over when Waldo speaks, never over whether it thinks: a run at 23:30 inside them reads,
// writes its notes, and its message waits in the outbox for the end of the quiet window.
describe('a loop run inside the owner\'s quiet hours', () => {
  it('at 23:30 the run reads and writes its notes, and its message is held until 07:00', async () => {
    vi.setSystemTime(Date.parse(`${DAY}T23:30:00Z`));
    const quietEnd = Date.parse(`${DAY}T07:00:00Z`) + 86_400_000;
    const quiet = async (state: DurableObjectState) => {
      loopBook(state.storage.sql, { newId: () => 'q', now: Date.now }).setProactivity({ quiet_start: '22:00', quiet_end: '07:00', volume: 'high' });
    };
    const said = 'Three arrivals this evening; nothing needs you before morning.';
    let notes = '', held: { deliverAt?: number; dueAt?: number } | undefined;
    const result = await run('quiet-run-thinks', [
      { name: 'memory_files', arguments: JSON.stringify({ command: 'view', path: 'notes' }) },
      { name: 'memory_files', arguments: JSON.stringify({ command: 'write', path: 'notes', read_revision: 1, content: `${KNOW_THE_OWNER}\nEvening arrivals noted at Place 1 to 3.`, reason: 'evening look' }) },
      endRunCall(sends(said)),
    ], quiet, {}, state => {
      notes = memoryFiles(state.storage.sql).read('notes').lines.map(line => line.text).join('\n');
      held = (state.storage.kv.get<{ id: string; deliverAt?: number; dueAt?: number }[]>('telegram_final_outbox_v1') ?? []).find(record => record.id === 'loop:facts:seed');
    });
    expect(result.left).toBe(0);
    expect(model.requests.filter(sent => sent.includes('This run:')).length).toBeGreaterThan(0);
    expect(notes).toBe(`${KNOW_THE_OWNER}\nEvening arrivals noted at Place 1 to 3.`);
    expect(held).toMatchObject({ deliverAt: quietEnd });
    expect(held!.dueAt).toBeGreaterThanOrEqual(quietEnd);
  });
});
