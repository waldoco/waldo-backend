import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { FIRST_RUN_ID, FIRST_RUN_NOTE, onboardingArrived } from '../src/onboarding/core-set';
import { HEALTH_INTAKE_KEY, HEALTH_REREAD_KEY } from '../src/onboarding/health-intake';
import { SETUP_REDO_AT_KEY } from '../src/onboarding/report-gate';
import { firstReport } from '../src/output/first-report';
import { KNOW_THE_OWNER, KNOW_THE_OWNER_MARK } from '../src/onboarding/know-the-owner';
import { memoryFiles } from '../src/memory/memory-files';
import { loopJobs } from '../src/tasks/loop-jobs';
import { loopBook } from '../src/channels/loops';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { setHealthModelUse } from '../src/ingress/health-consent';
import { skipBaselines } from './helpers/baseline-clock';

// The owner creates their login and Waldo's main agent starts: the app's first onboarding call arms one loop run, with no wait
// for answers or connections, and that run carries the standing goal to know the owner. Every later run reads the same goal
// from Waldo's own notes. Through the real owner object, with a scripted model: the calls prove the plumbing, not judgment.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    model.requests.push(sent);
    const reply = (text: string, call?: Call) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{"add":[],"corrections":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}');
    // A tool find_tools named is called by name, as the loop does; otherwise the script advances only on a tool the run offers.
    const next = sent.includes('This run:') && model.script[0] && request.request.tools?.some(tool => tool.name === model.script[0]!.name || tool.name === 'find_tools') ? model.script.shift() : undefined;
    return next ? reply('', next) : reply('Done.');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '6c4d5e6f-7a81-4b9c-8dae-2f3a4b5c6d7e';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const call = (name: string, args: Record<string, unknown>): Call => ({ name, arguments: JSON.stringify(args) });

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
const freshAccount = (work: (o: { state: DurableObjectState; owner: InstanceType<typeof OwnerDO>; start(id: string): Promise<Response>; runs(): string[] }) => Promise<void>) => {
  const name = `sign-up-wakes-${n++}`;
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', name);
    const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TELEGRAM_ID: undefined, WALDO_OWNER_TIMEZONE: 'UTC', WALDO_TOOL_LOADER: 'harness' });
    const start = (id: string) => owner.fetch(new Request('https://telegram-owner/app/v1/onboarding/actions', {
      method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: id, action: 'start' }),
    }));
    const runs = () => state.storage.sql.exec<{ note: string | null }>("SELECT note FROM trace_log WHERE hop = 'one_loop'").toArray().map(row => row.note ?? '');
    try { await work({ state, owner, start, runs }); } finally { await state.storage.deleteAlarm(); }
  });
};
const runDue = async (state: DurableObjectState, owner: InstanceType<typeof OwnerDO>) => { skipBaselines(state, 'UTC'); await state.storage.deleteAlarm(); await owner.alarm(); };

describe('creating a login starts the main agent', () => {
  it('the first onboarding call arms one loop run, a repeat arms none, and the run carries the goal, reads and writes', async () => {
    await freshAccount(async ({ state, owner, start, runs }) => {
      // Mail, calendar and health connected, as they are once the owner links them; the reads themselves fail on this fixture.
      setHealthModelUse(state.storage.kv, true);
      await state.storage.put('origin', 'https://fixture.invalid');
      await state.storage.put('google:accounts', [{ id: 'local:owner@example.test', email: 'owner@example.test', refresh_token: 'synthetic-offline-only',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.events'] }]);
      expect((await start('sign-up-start-1')).status).toBe(200);
      expect((await start('sign-up-start-2')).status).toBe(200);
      const book = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      expect(book.get(FIRST_RUN_ID)).toMatchObject({ status: 'armed' });
      model.script = [
        call('find_tools', { names: ['search_communication'] }), call('search_communication', { query: 'newer_than:30d' }), call('get_health', {}), call('query_calendar', {}),
        call('remember', { kind: 'routine', text: 'Signs up late in the evening', evidence_quote: 'created the account at night' }),
        call('memory_files', { command: 'write', path: 'notes', read_revision: 1, content: `${KNOW_THE_OWNER}\nFirst pass: nothing connected yet; ask about mail and health.`, reason: 'first pass' }),
        call('end_run', { outcome: 'silent', reason: 'first read done, nothing to say yet' }),
      ];
      await runDue(state, owner);
      expect(runs()).toHaveLength(1);
      const read = model.requests.filter(request => request.includes('This run:'));
      expect(read[0]).toContain('know the owner');
      expect(model.script).toEqual([]);
      for (const tool of ['search_communication', 'get_health', 'query_calendar']) expect(read.some(request => request.includes(`"name":"${tool}","arguments"`) && request.includes('"tool_turns"'))).toBe(true);
      expect(claimStore(state.storage.sql).claims().some(claim => claim.text === 'Signs up late in the evening')).toBe(true);
      expect(book.get(FIRST_RUN_ID)?.status).not.toBe('armed');

      // A later run, woken by facts, reads the same goal.
      await book.arm({ id: 'follow_up:later:0', kind: 'follow_up', due_at: Date.now() - 1, note: 'Look again.', set_by: 'model' });
      model.requests = []; model.script = [call('end_run', { outcome: 'silent', reason: 'nothing new' })];
      await runDue(state, owner);
      expect(model.requests.filter(request => request.includes('This run:')).some(request => request.includes('know the owner'))).toBe(true);
    });
  });

  it('a fresh account with nothing connected still gets the run and the goal', async () => {
    await freshAccount(async ({ state, owner, start, runs }) => {
      expect((await start('sign-up-bare-1')).status).toBe(200);
      model.script = [call('end_run', { outcome: 'silent', reason: 'nothing connected yet' })];
      await runDue(state, owner);
      expect(runs()).toEqual(['silent']);
      expect(model.requests.filter(request => request.includes('This run:')).some(request => request.includes('know the owner'))).toBe(true);
    });
  });

  it('a sign-up late at night still thinks: quiet hours change when Waldo speaks, never whether the run thinks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-03T23:30:00Z'));
    try {
      await freshAccount(async ({ state, owner, start, runs }) => {
        loopBook(state.storage.sql, { newId: () => 'q', now: Date.now }).setProactivity({ quiet_start: '22:00', quiet_end: '07:00', volume: 'high' });
        expect((await start('sign-up-night-1')).status).toBe(200);
        model.script = [call('end_run', { outcome: 'silent', reason: 'late; read in the morning' })];
        await runDue(state, owner);
        expect(runs()).toEqual(['silent']);
        expect(model.requests.some(request => request.includes('This run:') && request.includes('know the owner'))).toBe(true);
      });
    } finally { vi.useRealTimers(); }
  });

  it('onboarding run again on an existing account adds the goal to notes already written, once', async () => {
    await freshAccount(async ({ state, owner, start }) => {
      const files = memoryFiles(state.storage.sql);
      files.insert({ name: 'notes', read_revision: 0, lines: [{ text: 'Prefers short replies before 9.', by: 'waldo', outside: false }], written_by: 'waldo', reason: 'an earlier run', run_id: null, at: Date.now() });
      expect((await start('onboarding-rerun-1')).status).toBe(200);
      expect((await start('onboarding-rerun-2')).status).toBe(200);
      model.script = [call('end_run', { outcome: 'silent', reason: 'nothing new' })];
      await runDue(state, owner);
      const text = files.read('notes').lines.map(line => line.text).join('\n');
      expect(text.split(KNOW_THE_OWNER_MARK)).toHaveLength(2);
      expect(text).toContain('Prefers short replies before 9.');
      expect(text.startsWith(KNOW_THE_OWNER_MARK)).toBe(true);
    });
  });
});

// The owner sets up again on an account whose onboarding finished: a real redo. Their start arms a first run of its own (the
// finished one does not block it) and, when an earlier health read ran, a fresh one over the history as it stands now. A
// second start while either waits stacks nothing; finishing again or answering a question arms no first run.
describe('setting up again on a finished account', () => {
  const finished = async (state: DurableObjectState, owner: InstanceType<typeof OwnerDO>, start: (id: string) => Promise<Response>) => {
    expect((await start('redo-first-start')).status).toBe(200);
    model.script = [call('end_run', { outcome: 'silent', reason: 'first read done' })];
    await runDue(state, owner);
    state.storage.sql.exec('UPDATE onboarding_runs SET completed_at = ? WHERE id = 1', Date.now());
    model.requests = [];
  };
  const firstRuns = (state: DurableObjectState) => state.storage.sql.exec<{ id: string; status: string }>("SELECT id, status FROM loop_timer_notes WHERE substr(id, 1, ?) = ? ORDER BY created_at, id", FIRST_RUN_ID.length, FIRST_RUN_ID).toArray();
  const intakes = (state: DurableObjectState) => state.storage.sql.exec<{ idempotency_key: string; status: string; brief_json: string }>("SELECT idempotency_key, status, brief_json FROM task_jobs WHERE origin = 'machine:health_intake' ORDER BY created_at").toArray();
  // Waldo's earlier read of the history, as the first intake left it: one entry, and the marker that it ran.
  const readBefore = (state: DurableObjectState) => {
    setHealthModelUse(state.storage.kv, true);
    state.storage.kv.put('health_intake_started', Date.now() - 86_400_000);
    claimStore(state.storage.sql, (work) => state.storage.transactionSync(work)).add({ kind: 'pattern', text: 'Sleeps longer on weekends.', source: 'inferred', evidence: 'first read of the owner\'s health history', origin: 'health_intake', area: 'body' }, new Date().toISOString());
  };

  it('a start arms a new first run with the first-run note, and a second start while it waits arms none', async () => {
    await freshAccount(async ({ state, owner, start, runs }) => {
      await finished(state, owner, start);
      expect(firstRuns(state)).toEqual([{ id: FIRST_RUN_ID, status: 'done' }]);
      expect((await start('redo-again-1')).status).toBe(200);
      expect((await start('redo-again-2')).status).toBe(200);
      await vi.waitFor(() => expect(firstRuns(state).filter(row => row.status === 'armed')).toHaveLength(1), { timeout: 5_000, interval: 20 });
      const [, again] = firstRuns(state);
      expect(again!.id.startsWith(`${FIRST_RUN_ID}:`)).toBe(true);
      model.script = [call('end_run', { outcome: 'silent', reason: 'read everything again' })];
      await runDue(state, owner);
      expect(runs()).toEqual(['silent', 'silent']);
      expect(model.requests.some(request => request.includes('This run:') && request.includes(JSON.stringify(FIRST_RUN_NOTE).slice(1, -1)))).toBe(true);
      expect(firstRuns(state).every(row => row.status === 'done')).toBe(true);
    });
  });

  it('a start with an earlier health read enqueues one fresh read under a key of its own, carrying the earlier entries; a second start stacks none', async () => {
    await freshAccount(async ({ state, owner, start }) => {
      await finished(state, owner, start);
      readBefore(state);
      expect((await start('redo-health-1')).status).toBe(200);
      await vi.waitFor(() => expect(intakes(state)).toHaveLength(1), { timeout: 5_000, interval: 20 });
      expect((await start('redo-health-2')).status).toBe(200);
      await vi.waitFor(() => expect(firstRuns(state).filter(row => row.status === 'armed')).toHaveLength(1), { timeout: 5_000, interval: 20 });
      const [read] = intakes(state);
      expect(intakes(state)).toHaveLength(1);
      expect(read!.idempotency_key.startsWith(HEALTH_REREAD_KEY)).toBe(true);
      expect(read!.idempotency_key).not.toBe(HEALTH_INTAKE_KEY);
      expect(read!.brief_json).toContain('Sleeps longer on weekends.');
      expect(read!.brief_json).toContain('replaces');
    });
  });

  it('with health not readable, the start still arms the first run and enqueues no health read', async () => {
    await freshAccount(async ({ state, owner, start }) => {
      await finished(state, owner, start);
      readBefore(state);
      setHealthModelUse(state.storage.kv, false);
      expect((await start('redo-off-1')).status).toBe(200);
      await vi.waitFor(() => expect(firstRuns(state).filter(row => row.status === 'armed')).toHaveLength(1), { timeout: 5_000, interval: 20 });
      expect(intakes(state)).toEqual([]);
    });
  });

  // A redo's setup answers wake the agent too (the answers route calls the same arrival without the redo mark): with the
  // redo's start, in either order, one first run is armed and the answers ride a facts wake.
  it('a redo\'s answers and its start, in either order, arm one first run', async () => {
    await freshAccount(async ({ state, owner, start }) => {
      await finished(state, owner, start);
      const book = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      expect(await onboardingArrived(book, Date.now(), false)).toBe('woke');
      expect(await onboardingArrived(book, Date.now() + 1, true)).toBe('first_run');
      expect(await onboardingArrived(book, Date.now() + 2, false)).toBe('woke');
      expect(await onboardingArrived(book, Date.now() + 3, true)).toBe('woke');
      expect(firstRuns(state).filter(row => row.status === 'armed')).toHaveLength(1);
    });
  });

  // An owner who has used Waldo for a month sets up again: the first run after that start takes the first report, with what
  // Waldo knows now, old memory included, without waiting on a health upload's finish. Replacing an earlier report is in
  // one-loop-first-report.test.ts.
  it('an owner with month-old memory who starts again gets a first report from the redo\'s first run', async () => {
    await freshAccount(async ({ state, owner, start }) => {
      claimStore(state.storage.sql, (work) => state.storage.transactionSync(work)).add({ kind: 'fact', text: 'Works at Halden.', source: 'stated', evidence: 'said in chat' }, new Date(Date.now() - 30 * 86_400_000).toISOString());
      setHealthModelUse(state.storage.kv, true);
      await finished(state, owner, start);
      const report = () => { firstReport(state.storage.sql); return state.storage.sql.exec<{ taken_at: number; claims_json: string }>('SELECT taken_at, claims_json FROM first_report WHERE slot = 1').toArray()[0]; };
      const before = report();
      claimStore(state.storage.sql, (work) => state.storage.transactionSync(work)).add({ kind: 'fact', text: 'Moved to Pune.', source: 'stated', evidence: 'said in chat' }, new Date().toISOString());
      expect((await start('redo-report')).status).toBe(200);
      const redoAt = state.storage.kv.get<number>(SETUP_REDO_AT_KEY)!;
      expect(redoAt).toBeGreaterThan(before?.taken_at ?? 0);
      await vi.waitFor(() => expect(firstRuns(state).filter(row => row.status === 'armed')).toHaveLength(1), { timeout: 5_000, interval: 20 });
      model.script = [call('end_run', { outcome: 'silent', reason: 'read everything again' })];
      await runDue(state, owner);
      const after = report()!;
      expect(after.taken_at).toBeGreaterThanOrEqual(redoAt);
      expect(after.claims_json).toContain('Works at Halden.');
      expect(after.claims_json).toContain('Moved to Pune.');
    });
  });

  it('a start during onboarding, before it finished, arms no second first run', async () => {
    await freshAccount(async ({ state, owner, start }) => {
      expect((await start('mid-start-1')).status).toBe(200);
      model.script = [call('end_run', { outcome: 'silent', reason: 'first read done' })];
      await runDue(state, owner);
      expect((await start('mid-start-2')).status).toBe(200);
      expect(firstRuns(state)).toEqual([{ id: FIRST_RUN_ID, status: 'done' }]);
    });
  });
});
