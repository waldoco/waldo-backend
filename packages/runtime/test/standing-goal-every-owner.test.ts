import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_RUN_ID } from '../src/onboarding/core-set';
import { KNOW_THE_OWNER, KNOW_THE_OWNER_MARK } from '../src/onboarding/know-the-owner';
import { waldoNotesBook } from '../src/channels/waldo-notes';
import { memoryFiles, writeAsWaldo } from '../src/memory/memory-files';
import { loopJobs } from '../src/tasks/loop-jobs';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { skipBaselines } from './helpers/baseline-clock';

// Every owner carries the standing goal, not only one who runs onboarding: an account from before the goal gets it on its next
// loop run, in the notes file. A run that ends with nothing to send can still write to
// its memory files first. Through the real owner object, with a scripted model: the calls prove the plumbing, not judgment.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    model.requests.push(sent);
    const reply = (text: string, call?: Call) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    const next = sent.includes('This run:') && model.script[0] && request.request.tools?.some(tool => tool.name === model.script[0]!.name || tool.name === 'find_tools') ? model.script.shift() : undefined;
    return next ? reply('', next) : reply('Done.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '7d5e6f70-8b92-4cad-9ebf-3a4b5c6d7e8f';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const call = (name: string, args: Record<string, unknown>): Call => ({ name, arguments: JSON.stringify(args) });
const EARLIER_GOAL = [
  KNOW_THE_OWNER_MARK,
  '- Read their mail in depth for at least the last 15 days and across at least the last 30, every connected account; go further back with your tools whenever it helps.',
  '- Read all the health history you may read, their calendar behind and ahead, and their public and social profile through the look-up they agreed to.',
  '- Hand long or parallel reads to workers (start_task) and keep talking with the owner while they run.',
  '- Connect the dots: save what you learn as spots, join spots into patterns, keep the memory files current, and open loops for what you will follow up on.',
  '- Whatever is not connected yet, read when it arrives, and ask the owner about what only they can tell you.',
].join('\n');

beforeEach(() => {
  model.script = []; model.requests = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

let n = 0;
const existingAccount = (work: (o: { state: DurableObjectState; runDue(): Promise<void>; runs(): string[] }) => Promise<void>, fresh = false) => account(work, fresh);
const account = (work: (o: { state: DurableObjectState; runDue(): Promise<void>; runs(): string[] }) => Promise<void>, fresh: boolean) => {
  const name = `standing-goal-${n++}`;
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TELEGRAM_ID: undefined, WALDO_OWNER_TIMEZONE: 'UTC', WALDO_TOOL_LOADER: 'harness' });
    const book = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
    let due = 0;
    const runDue = async () => {
      await book.arm({ id: `follow_up:${name}:${due++}`, kind: 'follow_up', due_at: Date.now() - 1, note: 'Look again.', set_by: 'model' });
      skipBaselines(state, 'UTC'); await state.storage.deleteAlarm(); await owner.alarm();
    };
    // The account already exists: it was opened through the app once, so the owner object knows it. Onboarding seeds nothing.
    const opened = await owner.fetch(new Request('https://telegram-owner/app/v1/onboarding/actions', {
      method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: `${name}-open`, action: 'start' }),
    }));
    expect(opened.status).toBe(200);
    expect(waldoNotesBook(state.storage.sql).read().text).not.toContain(KNOW_THE_OWNER_MARK);
    if (!fresh) book.complete(FIRST_RUN_ID, 'ran before this test');
    const runs = () => state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.note ?? '');
    try { await work({ state, runDue, runs }); } finally { await state.storage.deleteAlarm(); }
  });
};
const runPrompts = () => model.requests.filter(request => request.includes('This run:'));

describe('the standing goal reaches every owner', () => {
  it('an existing owner whose notes lack the goal gets it on their next loop run, above what is there, once', async () => {
    await existingAccount(async ({ state, runDue, runs }) => {
      const files = memoryFiles(state.storage.sql), text = () => files.read('notes').lines.map(line => line.text).join('\n');
      files.insert({ name: 'notes', read_revision: 0, lines: [{ text: 'Prefers short replies before 9.', by: 'waldo', outside: false }], written_by: 'waldo', reason: 'an earlier run', run_id: null, at: Date.now() });
      model.script = [call('end_run', { outcome: 'nothing_to_send', reason: 'nothing new' })];
      await runDue();
      expect(runs()).toHaveLength(1);
      expect(text().startsWith(KNOW_THE_OWNER)).toBe(true);
      expect(text()).toContain('Prefers short replies before 9.');
      expect(runPrompts()[0]).toContain('question that conclusion');

      model.requests = []; model.script = [call('end_run', { outcome: 'nothing_to_send', reason: 'nothing new' })];
      await runDue();
      expect(text().split(KNOW_THE_OWNER_MARK)).toHaveLength(2);
    });
  });

  it('a goal the old notes page carried from before these principles is brought up to date in the notes file', async () => {
    await existingAccount(async ({ state, runDue }) => {
      const notes = waldoNotesBook(state.storage.sql);
      notes.write({ text: `${EARLIER_GOAL}\n\nPriya owes the lease reply.`, revision: 0, by: 'waldo', outside: false, at: new Date().toISOString() });
      model.script = [call('end_run', { outcome: 'nothing_to_send', reason: 'nothing new' })];
      await runDue();
      expect(memoryFiles(state.storage.sql).read('notes').lines.map(line => line.text).join('\n')).toBe(`${KNOW_THE_OWNER}\nPriya owes the lease reply.`);
    });
  });

  it('the goal goes into the notes file, keeping the owner\'s lines', async () => {
    await existingAccount(async ({ state, runDue }) => {
      const files = memoryFiles(state.storage.sql);
      files.insert({ name: 'notes', read_revision: 0, lines: [{ text: 'Call mum on Sundays.', by: 'owner', outside: false }], written_by: 'owner', reason: 'r', run_id: null, at: Date.now() });
      model.script = [call('end_run', { outcome: 'nothing_to_send', reason: 'nothing new' })];
      await runDue();
      const lines = files.read('notes').lines;
      expect(lines[0]).toEqual({ text: KNOW_THE_OWNER_MARK, by: 'waldo', outside: false });
      expect(lines).toContainEqual({ text: 'Call mum on Sundays.', by: 'owner', outside: false });
      expect(model.requests.some(request => request.includes('question that conclusion'))).toBe(true);
    });
  });
});

describe('how far back a run reads is the model\'s call', () => {
  // The goal asks for a deep first read and reading by need after it; no window is set in code. The scripted calls prove that
  // a first run may reach far back and that a later run is not made to: which one the model chooses is judged on traces.
  it('a fresh account\'s first run carries the first-read principle and may search far back; a later run need not search', async () => {
    await existingAccount(async ({ runDue, runs }) => {
      model.script = [
        call('find_tools', { names: ['search_communication'] }), call('search_communication', { query: 'newer_than:365d' }),
        call('end_run', { outcome: 'nothing_to_send', reason: 'first read under way' }),
      ];
      await runDue();
      const first = runPrompts();
      expect(first[0]).toContain('until you have their whole picture');
      expect(model.script).toEqual([]);
      expect(first.some(request => request.includes('newer_than:365d') && request.includes('"tool_turns"'))).toBe(true);

      model.requests = []; model.script = [call('end_run', { outcome: 'nothing_to_send', reason: 'nothing pending' })];
      await runDue();
      expect(model.script).toEqual([]);
      expect(runPrompts().some(request => request.includes('"name":"search_communication","arguments"'))).toBe(false);
      expect(runs().length).toBeGreaterThan(1);
    }, true);
  });
});

describe('a quiet run still records what it learned', () => {
  it('a run that ends with nothing to send writes its open loops to a memory file in the same run', async () => {
    await existingAccount(async ({ state, runDue, runs }) => {
      const files = memoryFiles(state.storage.sql);
      writeAsWaldo(files, { name: 'profile', read_revision: 0, content: 'Works from Pune.', reason: 'r', run_id: null, at: Date.now(), budgetTokens: 2000, outside: false });
      model.script = [
        call('memory_files', { command: 'create', path: 'loops/open.md', summary: 'Open threads', content: 'Suyash asked about the gym booking; no reply yet.', reason: 'quiet run, keep the loop' }),
        call('end_run', { outcome: 'nothing_to_send', reason: 'nothing needs the owner now' }),
      ];
      await runDue();
      expect(runs()).toHaveLength(1);
      expect(model.script).toEqual([]);
      expect(files.read('loops/open.md')).toMatchObject({ revision: 1, lines: [{ text: 'Suyash asked about the gym booking; no reply yet.', by: 'waldo' }] });
    });
  });
});
