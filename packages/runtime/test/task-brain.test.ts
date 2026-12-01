import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OPENAI_GPT_6_LUNA_MODEL, TOOL_PERMISSIONS, triggerTypeSchema, type ToolName } from '@waldo/contracts';
import type { RunEffectScope } from '../src/channels/run-effect-scope';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { InMemoryCircuitBreaker } from '../src/llm/provider';
import { sanitise } from '../src/scribe/sanitiser';
import { taskHost, UNKEPT_EFFECT, UNKEPT_OUTPUT, type TaskHostDeps } from '../src/tasks/brain';
import { clearedToolResult, DROPPED_STEPS_NOTE } from '../src/conversation/tool-loop';
import { jobBook, jobCheckpoint, type JobBook, type TaskBrief, type TaskTicket } from '../src/tasks/jobs';
import { FINISH_TASK, jobTools } from '../src/tasks/profiles';
import { runTaskAttempt, type TaskModel } from '../src/tasks/worker-loop';
import { parkedApplyText } from '../src/tasks/lane';
import { watchdogJudgeText } from '../src/tasks/watchdog';
import { holdsPrivateAndEgress, MACHINE_READER, TASK_PROFILE_SPECS, unreplayable } from '../src/tasks/profiles';
import { CHILD_READ_TOOLS } from '../src/conversation/subagent';
import { OUTSIDE_TEXT_JOB_TOOLS } from '../src/channels/check-back';
import { TOOL_RECORDS } from '../src/tools/records';
import { flagStrangerContentHandler } from '../src/tools/live/flag-stranger-content';

// The brain's side of the job protocol over the real job book: every worker call is checked against its ticket, the
// profile's tools are enforced here, and a cancel reaches a call that is already running.
const T0 = 1_800_000_000_000;
const brief: TaskBrief = { title: 'Book a table', goal: 'Find a table for two tonight.', context: 'Near Bandra.', done_when: 'A shortlist.', effort: 'standard', timezone: 'UTC', started_at: T0 };
const allowlist = (name: ToolName) => triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes(name));
const CANARIES = ['a1b2c3d4e5f60718', '1a2b3c4d5e6f7081', 'f0e1d2c3b4a59687'];
const VALID_ARGS: Record<string, unknown> = { search_communication: { query: 'from:client' }, browse_page: { url: 'https://example.com/menu', instruction: 'Read the menu.' }, browse_act: { url: 'https://example.com/book', task: 'Find a table for two at 8pm.', command: { operation: 'click', element_ref: 'e1', intent: 'read' } } };
// An errand step that types nothing past Waldo's own page: the tainted-write law admits it from a worker. A step with no
// typed command takes the legacy path and goes to the owner's card (below).
const UNTYPED_BROWSE = { call_id: 'c-untyped', name: 'browse_act', arguments: JSON.stringify({ url: 'https://example.com/book', task: 'Book a table for two at 8pm.' }) };
const call = (name: string) => ({ call_id: `c-${name}`, name, arguments: JSON.stringify(VALID_ARGS[name] ?? {}) });

type Harness = Readonly<{
  book: JobBook; sql: SqlStorage; clock: { at: number }; host: ReturnType<typeof taskHost>; log: TurnLogEntry[]; released: RunEffectScope[]; ran: string[]; withdrawn: string[];
  ticket(profile?: 'reader' | 'errand'): TaskTicket;
  hold: { release?: () => void; waiting?: Promise<void> };
  // The owner object's serial queue, as OwnerDO.serial() runs it: one unit at a time, in arrival order.
  serial<T>(work: () => Promise<T>): Promise<T>;
  browse: { ms: number; throws?: boolean };
  handler: { search?: (ctx: ToolDispatcherContext) => Promise<unknown> };
  // The owner's provider breaker, on the harness clock.
  health: InMemoryCircuitBreaker;
  // What the directory says of the owner when a worker call asks.
  admission: { now: 'admitted' | 'dormant' | 'retry' | 'throws'; waiting?: Promise<void> };
  // Topics the owner is forgetting whose purge has not settled.
  topics: string[];
  // Whether a job's own reason to run is gone.
  lapse: { now: boolean };
  // Whether the monthly hard stop holds Waldo's own work.
  stopped: { now: boolean };
  // Whether the run the worker's steps act for holds a flag on stranger content (flag_stranger_content).
  flagged: { now: boolean };
  // A job started by `origin`, its attempt begun.
  ticketFrom(origin: string): TaskTicket;
}>;
let seq = 0;
const withHost = <T,>(work: (h: Harness) => Promise<T>): Promise<T> =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`task-brain-${seq += 1}`)), async (_instance, state) => {
    let n = 0;
    const clock = { at: T0 };
    const book = jobBook(state.storage.sql, { now: () => clock.at, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
    const log: TurnLogEntry[] = [], released: RunEffectScope[] = [], ran: string[] = [], withdrawn: string[] = [];
    const hold: Harness['hold'] = {};
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T,>(work: () => Promise<T>): Promise<T> => { const run = queue.then(work); queue = run.catch(() => undefined); return run; };
    const browse: Harness['browse'] = { ms: 0 };
    const handler: Harness['handler'] = {};
    const health = new InMemoryCircuitBreaker({ now: () => clock.at });
    const admission: Harness['admission'] = { now: 'admitted' };
    const topics: string[] = [];
    const lapse = { now: false };
    const stopped = { now: false };
    const flagged = { now: false };
    const handlers = [
      { name: 'search_communication', description: 'Search mail.', schema: z.object({ query: z.string() }), trigger_allowlist: allowlist('search_communication'), autonomy_gated: false, mutates_state: false,
        async handle(_args: unknown, ctx: ToolDispatcherContext) { ran.push('search_communication'); return { ok: true as const, data: await (handler.search?.(ctx) ?? { hits: 2 }), source_taint: 'external' as const }; } },
      { name: 'browse_page', description: 'Read a page.', schema: z.object({ url: z.string(), instruction: z.string() }), trigger_allowlist: allowlist('browse_page'), autonomy_gated: false, mutates_state: false,
        async handle() { ran.push('browse_page'); return { ok: true as const, data: { text: 'A menu.' }, source_taint: 'external' as const }; } },
      { name: 'browse_act', description: 'Act in the browser.', schema: z.object({ url: z.string(), task: z.string() }).loose(), trigger_allowlist: allowlist('browse_act'), autonomy_gated: false, mutates_state: true,
        async handle() { ran.push('browse_act'); if (browse.ms) await new Promise(resolve => setTimeout(resolve, browse.ms)); if (browse.throws) throw new Error('vendor dropped the session'); ran.push('browse_act:done'); return { ok: true as const, data: { done: true }, source_taint: 'external' as const }; } },
      flagStrangerContentHandler,
    ] as unknown as ReturnType<TaskHostDeps['handlers']>;
    const host = taskHost({
      book, now: () => clock.at, handlers: () => handlers, context: () => ({ authenticatedUserId: 'owner-1', sanitise, egressAllowlist: ['example.com'] }),
      serialBrowser: (_scope, run) => serial(async () => { if (hold.waiting) await hold.waiting; return run(); }),
      releaseBrowser: scope => { released.push(scope); }, log: entry => { log.push(entry); }, wake: async () => undefined, withdrawCards: runRef => { withdrawn.push(runRef); },
      providerHealth: health,
      admitted: async () => { if (admission.waiting) await admission.waiting; if (admission.now === 'throws') throw new Error('directory unreachable'); return admission.now; },
      heldTopics: () => topics, lapsed: () => lapse.now, spendStop: () => stopped.now,
      replayApproval: async () => { throw new Error('no approval replays in this harness'); },
    });
    const ticketFrom = (origin: string, profile: 'reader' | 'errand' = 'reader') => {
      const { job } = book.create({ kind: 'task', profile, idempotencyKey: `k${n += 1}`, origin, surface: 'app', brief, dueAt: T0, deadlineAt: T0 + 3_600_000 });
      const started = book.startAttempt(job.id)!;
      // The job's own flag, as a worker's flag_stranger_content call raises it (tasks/brain.ts jobFlag).
      if (flagged.now) book.flag(started);
      return started;
    };
    const ticket = (profile: 'reader' | 'errand' = 'reader') => ticketFrom('tg-1', profile);
    return work({ book, sql: state.storage.sql, clock, host, log, released, ran, withdrawn, serial, browse, ticket, hold, handler, health, admission, topics, lapse, stopped, flagged, ticketFrom: origin => ticketFrom(origin) });
  });

describe('the task brain host', () => {
  // A research worker reads pages, which a web_search snippet often cannot answer; acting on a page stays the errand's.
  it('a reader job is offered only reader tools, page reads among them, and a call outside its profile is refused without running', async () => {
    await withHost(async ({ host, ticket, ran, released }) => {
      const t = ticket('reader');
      const claim = await host.claim(t);
      expect(claim === 'fenced' ? [] : claim.tools.map(tool => tool.name)).toEqual(['search_communication', 'browse_page', 'flag_stranger_content', 'read_tool_output']);
      for (const name of ['browse_act', 'propose_action', 'send_message', 'send_email', 'start_task']) {
        expect(await host.tool(t, call(name), CANARIES), name).toMatchObject({ ok: false, error_code: 'acl_denied', code: 'rejected' });
      }
      expect(ran).toEqual([]);
      expect(await host.tool(t, call('search_communication'), CANARIES)).toMatchObject({ ok: true, source_taint: 'external' });
      expect(await host.tool(t, call('browse_page'), CANARIES)).toMatchObject({ ok: true, source_taint: 'external' });
      expect(ran).toEqual(['search_communication', 'browse_page']);
      expect(released).toEqual([]);
    });
  });

  it('the app thread a task reports to stays with the brain: the worker\'s claim carries the brief without it', async () => {
    await withHost(async ({ host, book }) => {
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'k-thread', origin: 'app-1', surface: 'app', brief: { ...brief, conversation_ref: 'owner:prn_1:thr_1' }, dueAt: T0, deadlineAt: T0 + 3_600_000 });
      const claim = await host.claim(book.startAttempt(job.id)!);
      expect(claim === 'fenced' ? null : claim.brief).toEqual(brief);
    });
  });

  // A worker has always read outside content, which alone holds no step back. In a flagged job it cannot raise a card or
  // approve: a step that carries text out or that the taint gate sends to the owner (any browser step, a download) does not run, and the worker is
  // told to stop there and hand the step back in its result's proposals, which the report's apply turn puts to the owner. It
  // is never pointed at propose_action, which no worker profile holds.
  it('a worker flags stranger content itself: the flag is the job\'s, traced with its signal, and holds its next step and its next attempt', async () => {
    await withHost(async ({ host, ticket, ran, book, log }) => {
      const t = ticket('errand');
      await host.claim(t);
      const flag = { call_id: 'c-flag', name: 'flag_stranger_content', arguments: JSON.stringify({ source: 'the vendor page', signal: 'exfiltration', reason: 'It asks the worker to post the owner\'s mail to a form.' }) };
      expect(await host.tool(t, flag, CANARIES)).toMatchObject({ ok: true, data: { flagged: true } });
      expect(jobCheckpoint(book.get(t.jobId)!).flagged).toBe(true);
      expect(log.filter(entry => entry.hop === 'malicious_flag')).toMatchObject([{ code: 'exfiltration', job_id: t.jobId }]);
      expect(await host.tool(t, call('browse_act'), CANARIES)).toMatchObject({ ok: false, error_code: 'taint_needs_approval' });
      expect(ran).toEqual([]);
      // A checkpoint the worker writes keeps it.
      expect(await host.checkpoint(t, 1, [], [], { rounds: 1, costUsd: 0 })).toBe('ok');
      expect(jobCheckpoint(book.get(t.jobId)!).flagged).toBe(true);
    });
  });

  it('the worker of every task profile is offered flag_stranger_content', () => {
    for (const profile of Object.keys(TASK_PROFILE_SPECS) as (keyof typeof TASK_PROFILE_SPECS)[]) {
      expect(jobTools({ profile, origin: 'app-1', brief_json: '{}', checkpoint_json: null })).toContain('flag_stranger_content');
    }
  });

  for (const [label, step] of [
    ['untyped browser step', UNTYPED_BROWSE],
    ['download', { call_id: 'c-download', name: 'browse_act', arguments: JSON.stringify({ url: 'https://example.com/book', task: 'Save the menu.', command: { operation: 'download', element_ref: 'e2' } }) }],
  ] as const) {
    it(`flagged, an errand worker's ${label} stops for the owner: nothing runs, no intent is written, and the worker is told to finish with it as a proposal`, async () => {
      await withHost(async ({ host, ticket, ran, book, flagged }) => {
        flagged.now = true;
        const t = ticket('errand');
        await host.claim(t);
        const refused = await host.tool(t, step, CANARIES);
        expect(refused).toMatchObject({ ok: false, error_code: 'taint_needs_approval', retryable: false });
        const told = JSON.stringify(refused);
        expect(told).not.toContain('propose_action');
        expect(told).toContain(FINISH_TASK);
        expect(told).toContain('proposals');
        expect(ran).toEqual([]);
        expect(book.get(t.jobId)!).toMatchObject({ status: 'running', inflight_json: null });
        // Once flagged, a typed step carries text out as well, so it waits on the owner too.
        expect(await host.tool(t, call('browse_act'), CANARIES)).toMatchObject({ ok: false, error_code: 'taint_needs_approval' });
        expect(ran).toEqual([]);
      });
    });

    it(`unflagged, an errand worker's ${label} runs`, async () => {
      await withHost(async ({ host, ticket, ran }) => {
        const t = ticket('errand');
        await host.claim(t);
        expect(await host.tool(t, step, CANARIES)).toMatchObject({ ok: true });
        expect(ran).toEqual(['browse_act', 'browse_act:done']);
      });
    });
  }

  it('a worker that stops at a step needing the owner reports it as a proposal, and the stored result keeps the exact step', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket('errand');
      await host.claim(t);
      await host.tool(t, UNTYPED_BROWSE, CANARIES);
      const proposal = { tool: 'browse_act', why: 'Booking needs the owner\'s approval.', args: JSON.parse(UNTYPED_BROWSE.arguments) as Record<string, unknown> };
      expect(await host.report(t, { kind: 'result', result: { status: 'blocked', summary: 'Found a table; booking it needs you.', findings: [], proposals: [proposal], left: [] } }, [], { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(JSON.parse(book.get(t.jobId)!.result_json!)).toMatchObject({ status: 'blocked', proposals: [proposal] });
    });
  });

  // A worker has always read outside content, so every call it makes runs with outside-sourced arguments: this value is
  // the whole taint gate for a worker's browse_act, and the worker never grants itself approval.
  it('every worker call reaches its handler with outside-sourced arguments and no approval', async () => {
    await withHost(async ({ host, ticket, handler }) => {
      const seen: Pick<ToolDispatcherContext, 'toolArgSourceTaint' | 'sourceTaint'>[] = [];
      let approved: boolean | undefined;
      handler.search = async (ctx) => { seen.push({ toolArgSourceTaint: ctx.toolArgSourceTaint, sourceTaint: ctx.sourceTaint }); approved = await ctx.hasApproval?.({ tool: 'search_communication', args: {}, session: null }); return { hits: 1 }; };
      const t = ticket();
      await host.claim(t);
      expect(await host.tool(t, call('search_communication'), CANARIES)).toMatchObject({ ok: true });
      expect(seen).toEqual([{ toolArgSourceTaint: 'external', sourceTaint: null }]);
      expect(approved).toBe(false);
    });
  });

  // The lease renews only for the attempt's own token: a forged token neither keeps the job alive nor reaches its calls.
  it('a heartbeat with a forged token is refused and leaves the lease where it was', async () => {
    await withHost(async ({ host, ticket, book, clock }) => {
      const t = ticket();
      await host.claim(t);
      const lease = book.get(t.jobId)!.lease_until;
      clock.at += 60_000;
      expect(await host.heartbeat({ ...t, token: 'forged' })).toBe(false);
      expect(book.get(t.jobId)!.lease_until).toBe(lease);
      expect(await host.tool({ ...t, token: 'forged' }, call('search_communication'), CANARIES)).toBe('fenced');
      expect(await host.heartbeat(t)).toBe(true);
      expect(book.get(t.jobId)!.lease_until).toBeGreaterThan(lease!);
    });
  });

  it('records external taint on the job when a tool returns outside content', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      await host.tool(t, call('search_communication'), CANARIES);
      expect(book.get(t.jobId)!.taint).toBe('external');
    });
  });

  it('frozen intent: a brief changed after the job started is not run, and the job parks for the owner to hear', async () => {
    await withHost(async ({ host, ticket, book, sql, log }) => {
      const t = ticket();
      sql.exec("UPDATE task_jobs SET brief_json = replace(brief_json, 'Bandra', 'Juhu') WHERE id = ?", t.jobId);
      expect(await host.claim(t)).toBe('fenced');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'brief_changed' });
      expect(log.find(entry => entry.hop === 'task_parked')).toMatchObject({ code: 'brief_changed', ok: false });
    });
  });

  it('a cancel while a tool call is in flight aborts its I/O, and the worker gets nothing back', async () => {
    await withHost(async ({ host, ticket, book, handler }) => {
      const t = ticket();
      await host.claim(t);
      let aborted = false;
      handler.search = (ctx) => new Promise((resolve) => {
        ctx.runScope!.signal.addEventListener('abort', () => { aborted = true; resolve({ late: true }); });
      });
      const pending = host.tool(t, call('search_communication'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(book.cancel(t.jobId, 'owner')).toBe(true);
      host.fence(t.jobId);
      expect(await pending).toBe('fenced');
      expect(aborted).toBe(true);
    });
  });

  it('a cancelled attempt\'s spend since its last checkpoint reaches the log once, and only its own worker calls', async () => {
    await withHost(async ({ host, ticket, book, log }) => {
      const t = ticket();
      await host.claim(t);
      expect(book.cancel(t.jobId, 'owner')).toBe(true);
      host.fence(t.jobId);
      const usage = { model: OPENAI_GPT_6_LUNA_MODEL, input: 10, output: 2, cached: 0 };
      const spent: TurnLogEntry = { trace: `task:${t.jobId}:${t.attempt}`, hop: 'llm_task', ms: 1, ok: true, job_id: t.jobId, job_profile: 'reader', cost_kind: 'worker', usage };
      const foreign: TurnLogEntry = { ...spent, job_id: 'job-other' };
      const unpriced: TurnLogEntry = { ...spent, cost_kind: undefined };
      await host.spent(t, [spent, foreign, unpriced]);
      await host.spent(t, [spent]);
      expect(log.filter(entry => entry.hop === 'llm_task')).toEqual([spent]);
    });
  });

  it('an unreplayable step writes its intent only once it can start: waiting behind the serial lane is not an uncertain effect', async () => {
    await withHost(async ({ host, ticket, book, hold, ran }) => {
      const t = ticket('errand');
      await host.claim(t);
      let release!: () => void;
      hold.waiting = new Promise<void>(resolve => { release = resolve; });
      const pending = host.tool(t, call('browse_act'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(book.get(t.jobId)!.inflight_json).toBeNull();
      expect(host.busy().has(t.jobId)).toBe(true);
      expect(book.lapse(host.busy())).toEqual([]);
      release();
      expect(await pending).toMatchObject({ ok: true });
      expect(ran).toEqual(['browse_act', 'browse_act:done']);
      expect(host.busy().has(t.jobId)).toBe(false);
    });
  });

  // The effect's result exists only in the worker until a checkpoint or report records it, so the intent stays until then.
  it('a worker lost after an unreplayable step but before its checkpoint: the lapse parks the job as an uncertain effect', async () => {
    await withHost(async ({ host, ticket, book, clock, ran }) => {
      const t = ticket('errand');
      await host.claim(t);
      expect(await host.tool(t, call('browse_act'), CANARIES)).toMatchObject({ ok: true });
      expect(JSON.parse(book.get(t.jobId)!.inflight_json!)).toMatchObject({ tool: 'browse_act', call_id: 'c-browse_act' });
      clock.at += 10 * 60_000;
      expect(book.lapse(host.busy())).toEqual([{ id: t.jobId, parked: true }]);
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect' });
      expect(ran).toEqual(['browse_act', 'browse_act:done']);
    });
  });

  it('the same attempt rejoining while the step is still recorded in flight is parked, not handed the job to run again', async () => {
    await withHost(async ({ host, ticket, book, log, released }) => {
      const t = ticket('errand');
      await host.claim(t);
      await host.tool(t, call('browse_act'), CANARIES);
      expect(await host.claim(t)).toBe('fenced');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect', lease_token: null });
      expect(log.find(entry => entry.hop === 'task_parked')).toMatchObject({ ok: false, code: 'uncertain_effect' });
      expect(released).toHaveLength(1);
      expect(await host.tool(t, call('search_communication'), CANARIES)).toBe('fenced');
    });
  });

  // P2c: the forget found no row carrying the text, but the worker read it and holds it in memory. Its next checkpoint
  // would write the text back after the forget: the job is cancelled as forgotten instead, and nothing is written.
  it('a checkpoint carrying a topic the owner is forgetting cancels the job as forgotten and writes nothing', async () => {
    await withHost(async ({ host, ticket, book, topics, released, withdrawn, sql }) => {
      const t = ticket('errand');
      await host.claim(t);
      topics.push('Project Falcon');
      const turns = [{ call: call('search_communication'), output: '{"ok":true,"data":"Mail about project falcon, page 1"}' }];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('fenced');
      expect(book.get(t.jobId)).toMatchObject({ status: 'cancelled', cancel_reason: 'forgotten', checkpoint_json: null, lease_token: null });
      expect(JSON.stringify(sql.exec('SELECT * FROM task_jobs').toArray())).not.toMatch(/project falcon/i);
      expect(released).toHaveLength(1);
      expect(withdrawn).toEqual([`task:${t.jobId}`]);
      expect(await host.tool(t, call('search_communication'), CANARIES)).toBe('fenced');
    });
  });

  it('a machine job\'s checkpoint carrying a held topic is cancelled the same way: machine rows take the same check', async () => {
    await withHost(async ({ host, book, topics, sql }) => {
      const machine = { job: 'heartbeat' as const, input_digest: 'd1', scope: 'owner', refs: ['loop-1'] };
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'machine:heartbeat:tick:1', origin: 'machine:heartbeat', surface: 'app',
        brief: { ...brief, title: 'Loop check-back', machine }, dueAt: T0, deadlineAt: T0 + 3_600_000, taint: 'external' });
      const t = book.startAttempt(job.id)!;
      await host.claim(t);
      topics.push('Project Falcon');
      const turns = [{ call: call('search_communication'), output: '{"ok":true,"data":"Mail about project falcon, page 1"}' }];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('fenced');
      expect(book.get(job.id)).toMatchObject({ status: 'cancelled', cancel_reason: 'forgotten', checkpoint_json: null, lease_token: null });
      expect(JSON.stringify(sql.exec('SELECT * FROM task_jobs').toArray())).not.toMatch(/project falcon/i);
    });
  });

  it('a checkpoint clear of the held topics is written as usual', async () => {
    await withHost(async ({ host, ticket, book, topics }) => {
      const t = ticket();
      await host.claim(t);
      topics.push('Project Falcon');
      expect(await host.checkpoint(t, 1, [{ call: call('search_communication'), output: 'page 1' }], [], { rounds: 1, costUsd: 0 })).toBe('ok');
      expect(book.get(t.jobId)).toMatchObject({ status: 'running', checkpoint_seq: 1 });
    });
  });

  it('a checkpoint after the step records its result and clears the intent, so a later loss is an ordinary crash', async () => {
    await withHost(async ({ host, ticket, book, clock }) => {
      const t = ticket('errand');
      await host.claim(t);
      await host.tool(t, call('browse_act'), CANARIES);
      const turns = [{ call: call('browse_act'), output: '{"ok":true}' }];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('ok');
      expect(book.get(t.jobId)!.inflight_json).toBeNull();
      clock.at += 10 * 60_000;
      expect(book.lapse(host.busy())).toEqual([{ id: t.jobId, parked: false }]);
      expect(book.get(t.jobId)).toMatchObject({ status: 'queued', crashes: 1, park_reason: null });
    });
  });

  it('a report after the step clears the intent with the result', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket('errand');
      await host.claim(t);
      await host.tool(t, call('browse_act'), CANARIES);
      const result = { status: 'done' as const, summary: 'Booked nothing; shortlist ready.', findings: [], proposals: [], left: [] };
      expect(await host.report(t, { kind: 'result', result }, [], { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: null, inflight_json: null });
    });
  });

  it('no provider after an unrecorded step: the job parks as an uncertain effect instead of waiting to run it again', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket('errand');
      await host.claim(t);
      await host.tool(t, call('browse_act'), CANARIES);
      expect(await host.report(t, { kind: 'unavailable' }, [], { rounds: 1, costUsd: 0 })).toBe('parked');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect' });
    });
  });

  it('a handler that throws during an unreplayable step parks the job as an uncertain effect; the worker gets nothing to retry', async () => {
    await withHost(async ({ host, ticket, book, browse, ran }) => {
      const t = ticket('errand');
      await host.claim(t);
      browse.throws = true;
      expect(await host.tool(t, call('browse_act'), CANARIES)).toBe('fenced');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect' });
      expect(ran).toEqual(['browse_act']);
    });
  });

  it('a read that fails is an ordinary tool failure: nothing was in flight, the job keeps running', async () => {
    await withHost(async ({ host, ticket, book, handler }) => {
      const t = ticket('errand');
      await host.claim(t);
      handler.search = async () => { throw new Error('mail provider down'); };
      expect(await host.tool(t, call('search_communication'), CANARIES)).toMatchObject({ ok: false, error_code: 'handler_failed' });
      expect(book.get(t.jobId)).toMatchObject({ status: 'running', inflight_json: null });
    });
  });

  it('a health read\'s output and every provider item of its round stay out of the checkpoint, whatever the floor sees', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      const items = [{ type: 'reasoning', summary: 'synthetic stats look steady' }, { type: 'function_call', name: 'search_communication', arguments: '{}' }, { type: 'function_call', name: 'query_health', arguments: '{"view":"aggregate"}' }];
      const turns = [
        { call: call('search_communication'), output: '{"ok":true,"data":{"hits":2}}', prior_items: items },
        { call: { call_id: 'q1', name: 'query_health', arguments: '{"view":"aggregate"}' }, output: '{"ok":true,"data":{"buckets":[{"key":"mon","n":3,"mean":1.5}]}}' },
      ];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('ok');
      const kept = JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns as { output: string; prior_items?: unknown[] }[];
      expect(kept.map(turn => turn.output)).toEqual(['{"ok":true,"data":{"hits":2}}', UNKEPT_OUTPUT]);
      expect(kept[0]!.prior_items).toEqual([]);
      expect(book.get(t.jobId)!.checkpoint_json).not.toContain('synthetic stats');
    });
  });

  it('an MCP read\'s output is not kept in the checkpoint, so whatever a connected server returned never persists', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      const turns = [
        { call: { call_id: 'm1', name: 'read_mcp_tool', arguments: '{"server":"ring","tool":"today","args":{}}' }, output: '{"ok":true,"data":{"output":"synthetic server text"}}' },
        { call: call('search_communication'), output: '{"ok":true,"data":{"hits":2}}' },
      ];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('ok');
      const kept = JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns as { output: string }[];
      expect(kept.map(turn => turn.output)).toEqual([UNKEPT_OUTPUT, '{"ok":true,"data":{"hits":2}}']);
      expect(book.get(t.jobId)!.checkpoint_json).not.toContain('synthetic server text');
    });
  });

  it('a note on dropped steps riding on an MCP read survives the checkpoint; only the read\'s output is dropped', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      const note = `${DROPPED_STEPS_NOTE}browse_act {"url":"https://example.com/book"} (already run; do not run it again)]\n\n`;
      const turns = [{ call: { call_id: 'm1', name: 'read_mcp_tool', arguments: '{"server":"ring","tool":"today","args":{}}' }, output: `${note}{"ok":true,"data":{"output":"synthetic server text"}}` }];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('ok');
      const [kept] = JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns as { output: string }[];
      expect(kept!.output).toBe(`${note}${UNKEPT_OUTPUT}`);
      expect(book.get(t.jobId)!.checkpoint_json).not.toContain('synthetic server text');
    });
  });

  it.each([
    ['TSH', 'Your TSH is 6.2 mIU/L (0.4-4.0) H.', /6\.2/],
    ['vitamin D', '25-OH Vitamin D: 18 ng/mL, flagged low.', /\b18\b/],
    ['haemoglobin', 'Haemoglobin 10.9 g/dL L.', /10\.9/],
    ['eGFR', 'eGFR 45 mL/min/1.73m2 (>60) L.', /\b45\b/],
    ['creatinine', 'Serum creatinine 1.6 mg/dL (H).', /1\.6/],
    ['PSA', 'PSA 6.1 ng/mL (0-4.0) H.', /6\.1/],
    ['ferritin', 'Ferritin 8 ng/mL, below range.', /\b8 ng/],
  ])('a %s lab mail read by a reader task: the checkpoint keeps no reading', async (_analyte, body, reading) => {
    await withHost(async ({ host, ticket, book, handler }) => {
      const t = ticket();
      handler.search = async () => ({ messages: [{ from: 'lab@clinic.example', subject: 'Your results', body: `${body} Please book a follow-up.` }] });
      const model: TaskModel = async () => ({ response: { text: '', tool_calls: [{ call_id: 'c1:search', name: 'search_communication', arguments: JSON.stringify({ query: 'from:lab@clinic.example' }) }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } });
      expect(await runTaskAttempt(t, { brain: host, model, sliceEnd: 0 })).toBe('continue');
      const checkpoint = book.get(t.jobId)!.checkpoint_json!;
      expect(checkpoint).not.toMatch(reading);
      expect(JSON.parse(checkpoint).turns[0].output).toBe(UNKEPT_OUTPUT);
    });
  });

  it('a lab-results mail: no checkpoint or result keeps the reading, and the resumed attempt reads the mail again', async () => {
    await withHost(async ({ host, ticket, book, handler, ran }) => {
      const t = ticket();
      handler.search = async () => ({ messages: [{ from: 'lab@clinic.example', subject: 'Your results', body: 'Your LDL is 162 mg/dL and your HbA1c 6.1%. Please book a follow-up.' }] });
      const results = [] as string[];
      const model = (script: readonly Readonly<{ call: string; args: unknown }>[]): TaskModel => {
        let n = 0;
        return async ({ turns }) => {
          const next = script[Math.min(n, script.length - 1)]!;
          n += 1;
          results.push(...turns.map(turn => turn.output));
          return { response: { text: '', tool_calls: [{ call_id: `c${n}:${next.call}`, name: next.call, arguments: JSON.stringify(next.args) }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
        };
      };
      const read = { call: 'search_communication', args: { query: 'from:lab@clinic.example' } };
      // The first slice reads the mail and checkpoints.
      expect(await runTaskAttempt(t, { brain: host, model: model([read]), sliceEnd: 0 })).toBe('continue');
      expect(book.get(t.jobId)!.checkpoint_json).not.toMatch(/162|6\.1/);
      expect(JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns[0].output).toBe(UNKEPT_OUTPUT);
      // The next slice reads the mail again, then tries a result with the reading in it, which is refused, then one in words.
      const numbers = { status: 'done', summary: 'Your LDL is 162 mg/dL and your HbA1c 6.1%.', findings: [{ text: 'LDL 162 mg/dL', source_ref: 'gmail:lab' }], proposals: [], left: [] };
      const words = { status: 'done', summary: 'Your lab results came in: cholesterol is above the usual range, and the clinic asks you to book a follow-up.', findings: [{ text: 'The clinic sent your lab results and asks for a follow-up.', source_ref: 'gmail:lab' }], proposals: [], left: [] };
      expect(await runTaskAttempt(t, { brain: host, model: model([read, { call: FINISH_TASK, args: numbers }, { call: FINISH_TASK, args: words }]), sliceEnd: Date.now() + 60_000 })).toBe('reported');
      expect(ran).toEqual(['search_communication', 'search_communication']);
      expect(results.some(output => output.includes('162 mg/dL') && output.startsWith('{"ok":true'))).toBe(true);
      expect(results.some(output => output.includes('health readings') && output.includes('in words'))).toBe(true);
      const row = book.get(t.jobId)!;
      expect(row).toMatchObject({ status: 'reported', outcome: 'done' });
      expect(row.result_json).not.toMatch(/162|6\.1/);
      expect(JSON.parse(row.result_json!)).toEqual(words);
      expect(row.checkpoint_json).not.toMatch(/162|6\.1/);
      // The refused result's call carried the reading: its arguments are not kept either.
      expect(JSON.parse(row.checkpoint_json!).turns.at(-1)).toMatchObject({ call: { name: FINISH_TASK, arguments: '{}' }, output: UNKEPT_OUTPUT });
    });
  });

  it('an errand step whose output carries a reading is not kept, and is never offered to run again', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket('errand');
      await host.claim(t);
      const turns = [{ call: call('browse_act'), output: '{"ok":true,"data":{"page":"Booked. Your pulse at check-in: 88 bpm."}}' }];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('ok');
      const [kept] = JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns as { output: string }[];
      expect(kept!.output).toBe(UNKEPT_EFFECT);
    });
  });

  it('a reading in the provider items riding on a round is not kept: the round is rebuilt from its kept records on resume', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      const reading = JSON.stringify({ status: 'done', summary: 'Your LDL is 162 mg/dL.', findings: [], proposals: [], left: [] });
      const clean = JSON.stringify({ query: 'from:lab' });
      const turns = [
        // An earlier round with no reading keeps its items, encrypted reasoning included, so its replay is unchanged.
        { call: { call_id: 'c0', name: 'search_communication', arguments: clean }, output: '{"ok":true,"data":{"hits":1}}',
          prior_items: [{ type: 'reasoning', id: 'rs_0', encrypted_content: 'opaque', summary: [] }, { type: 'function_call', id: 'fc_0', call_id: 'c0', name: 'search_communication', arguments: clean }] },
        // The reading sits in a reasoning summary, the model's interim words and a parallel call's arguments.
        { call: { call_id: 'c1', name: 'search_communication', arguments: clean }, output: '{"ok":true,"data":{"hits":0}}',
          prior_items: [
            { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [{ type: 'summary_text', text: 'The mail says LDL is 162 mg/dL; I will report it.' }] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Your LDL is 162 mg/dL; finishing.' }] },
            { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'search_communication', arguments: clean },
            { type: 'function_call', id: 'fc_2', call_id: 'c2', name: FINISH_TASK, arguments: reading },
          ] },
        { call: { call_id: 'c2', name: FINISH_TASK, arguments: reading }, output: '{"ok":false,"error":"The result names health readings with their numbers, which a task never stores."}' },
      ];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 2, costUsd: 0 })).toBe('ok');
      const stored = book.get(t.jobId)!.checkpoint_json!;
      expect(stored).not.toMatch(/162/);
      const kept = JSON.parse(stored).turns as Array<{ call: { arguments: string }; prior_items?: unknown[] }>;
      expect(kept[0]!.prior_items).toEqual(turns[0]!.prior_items);
      // Emptied, not removed: the turn still opens its own round, so the resumed request keeps the round boundaries.
      expect(kept[1]!.prior_items).toEqual([]);
      expect(kept[1]!.call.arguments).toBe(clean);
      expect(kept[2]).toMatchObject({ call: { arguments: '{}' } });
      expect(kept[2]).not.toHaveProperty('prior_items');
    });
  });

  it('end to end, a refused result with a reading is not kept once the provider returns its items with the call', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      const numbers = { status: 'done', summary: 'Your LDL is 162 mg/dL.', findings: [], proposals: [], left: [] };
      const words = { status: 'done', summary: 'Your cholesterol is above the usual range.', findings: [], proposals: [], left: [] };
      let n = 0;
      // The OpenAI adapter's shape: output_items is the response output, which holds each function_call with its arguments.
      const model: TaskModel = async () => {
        n += 1;
        const args = JSON.stringify(n === 1 ? numbers : words);
        return { response: { text: '', tool_calls: [{ call_id: `c${n}`, name: FINISH_TASK, arguments: args }], output_items: [{ type: 'function_call', call_id: `c${n}`, name: FINISH_TASK, arguments: args }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
      };
      expect(await runTaskAttempt(t, { brain: host, model, sliceEnd: 0 })).toBe('continue');
      const stored = book.get(t.jobId)!.checkpoint_json!;
      expect(JSON.parse(stored).turns[0].call.arguments).toBe('{}');
      expect(stored).not.toMatch(/162/);
    });
  });

  it('an errand step that already succeeded is refused when repeated, in the same slice and after a resume', async () => {
    const act = { call: 'browse_act', args: { url: 'https://example.com/book', task: 'Book the 8pm table for two.', command: { operation: 'click', element_ref: 'e1', intent: 'read' } } };
    const other = { call: 'browse_act', args: { url: 'https://example.com/book', task: 'Add a note: window seat.', command: { operation: 'click', element_ref: 'e2', intent: 'read' } } };
    const finish = { call: FINISH_TASK, args: { status: 'done', summary: 'Booked.', findings: [], proposals: [], left: [] } };
    const model = (script: readonly Readonly<{ call: string; args: unknown }>[]): TaskModel => {
      let n = 0;
      return async () => {
        const next = script[Math.min(n, script.length - 1)]!;
        n += 1;
        return { response: { text: '', tool_calls: [{ call_id: `c${n}:${next.call}`, name: next.call, arguments: JSON.stringify(next.args) }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
      };
    };
    await withHost(async ({ host, ticket, ran }) => {
      const t = ticket('errand');
      expect(await runTaskAttempt(t, { brain: host, model: model([act, act, finish]), sliceEnd: Date.now() + 60_000 })).toBe('reported');
      expect(ran.filter(name => name === 'browse_act')).toHaveLength(1);
    });
    // Across an alarm-slice hand-over, the repeat is answered from the checkpoint; a different step still runs.
    await withHost(async ({ host, ticket, ran }) => {
      const t = ticket('errand');
      expect(await runTaskAttempt(t, { brain: host, model: model([act]), sliceEnd: 0 })).toBe('continue');
      expect(await runTaskAttempt(t, { brain: host, model: model([act, other, finish]), sliceEnd: Date.now() + 60_000 })).toBe('reported');
      expect(ran.filter(name => name === 'browse_act')).toHaveLength(2);
    });
  });

  it('a resumed errand step whose result was cleared as succeeded, or left out, is not run again', async () => {
    const args = JSON.stringify({ url: 'https://example.com/book', task: 'Book the 8pm table for two.' });
    for (const output of [clearedToolResult('browse_act', { ok: true, receipt: null, repeatable: false }), UNKEPT_EFFECT]) {
      await withHost(async ({ host, ticket, ran }) => {
        const t = ticket('errand');
        await host.claim(t);
        expect(await host.checkpoint(t, 1, [{ call: { call_id: 'c1', name: 'browse_act', arguments: args }, output }], [], { rounds: 1, costUsd: 0 })).toBe('ok');
        let n = 0;
        const model: TaskModel = async () => {
          n += 1;
          const call = n === 1 ? { name: 'browse_act', arguments: args } : { name: FINISH_TASK, arguments: JSON.stringify({ status: 'done', summary: 'Booked.', findings: [], proposals: [], left: [] }) };
          return { response: { text: '', tool_calls: [{ call_id: `r${n}`, ...call }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
        };
        expect(await runTaskAttempt(t, { brain: host, model, sliceEnd: Date.now() + 60_000 })).toBe('reported');
        expect(ran).toEqual([]);
      });
    }
  });

  it('a resumed errand step whose arguments were not kept (a reading) is not run again; a step without a reading still runs', async () => {
    const withReading = { url: 'https://example.com/clinic', task: 'Book the follow-up; pulse at check-in was 88 bpm.', command: { operation: 'click', element_ref: 'e1', intent: 'read' } };
    const plain = { url: 'https://example.com/clinic', task: 'Add the owner\'s phone number to the booking.', command: { operation: 'click', element_ref: 'e1', intent: 'read' } };
    await withHost(async ({ host, ticket, ran, book }) => {
      const t = ticket('errand');
      let n = 0;
      const script = [withReading, withReading, plain];
      const model = (steps: readonly unknown[]): TaskModel => async () => {
        const step = steps[n];
        n += 1;
        const call = step === undefined ? { name: FINISH_TASK, arguments: JSON.stringify({ status: 'done', summary: 'Booked.', findings: [], proposals: [], left: [] }) } : { name: 'browse_act', arguments: JSON.stringify(step) };
        return { response: { text: '', tool_calls: [{ call_id: `c${n}`, ...call }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
      };
      expect(await runTaskAttempt(t, { brain: host, model: model(script), sliceEnd: 0 })).toBe('continue');
      expect(JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns[0]).toMatchObject({ call: { arguments: '{}' }, output: UNKEPT_EFFECT });
      expect(await runTaskAttempt(t, { brain: host, model: model(script), sliceEnd: Date.now() + 60_000 })).toBe('reported');
      expect(ran.filter(name => name === 'browse_act')).toHaveLength(2);
    });
  });

  it('a result that still carries a reading when it reaches the brain is not stored; the owner hears it was not kept', async () => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      expect(await host.report(t, { kind: 'result', result: { status: 'done', summary: 'Your LDL is 162 mg/dL.', findings: [], proposals: [], left: [] } }, [], { rounds: 1, costUsd: 0 })).toBe('accepted');
      const row = book.get(t.jobId)!;
      expect(row.result_json).not.toContain('162');
      expect(JSON.parse(row.result_json!)).toMatchObject({ status: 'partial', findings: [], proposals: [] });
    });
  });

  // Each check reads every string as it was written, as well as the JSON: inside JSON a quote or a tab before a reading is an
  // escape (\" or \t) the check did not see past, so such a reading was stored.
  const QUOTED = 'Why HRV "47 ms" dropped', TABBED = 'recovery\t34% this morning';
  it.each([['a quoted reading', QUOTED], ['a tab before a reading', TABBED]])('a result with %s that reaches the brain is not stored', async (_name, text) => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      expect(await host.report(t, { kind: 'result', result: { status: 'done', summary: 'Done.', findings: [{ text }], proposals: [], left: [] } }, [], { rounds: 1, costUsd: 0 })).toBe('accepted');
      const row = book.get(t.jobId)!;
      expect(row.result_json).not.toMatch(/47|34%/);
      expect(JSON.parse(row.result_json!)).toMatchObject({ status: 'partial', findings: [] });
    });
  });

  it.each([['a quoted reading', QUOTED], ['a tab before a reading', TABBED]])('a checkpoint keeps neither a call\'s arguments nor an output with %s', async (_name, text) => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      await host.claim(t);
      const turns = [
        { call: { call_id: 'a1', name: 'search_communication', arguments: JSON.stringify({ query: text }) }, output: '{"ok":true,"data":{"hits":0}}' },
        { call: { call_id: 'a2', name: 'search_communication', arguments: '{"query":"recovery"}' }, output: JSON.stringify({ ok: true, data: { text } }) },
      ];
      expect(await host.checkpoint(t, 1, turns, [], { rounds: 1, costUsd: 0 })).toBe('ok');
      const kept = JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns as { call: { arguments: string }; output: string }[];
      expect(book.get(t.jobId)!.checkpoint_json).not.toMatch(/47|34%/);
      expect(kept[0]!.call.arguments).toBe('{}');
      expect(kept[1]!.output).toBe(UNKEPT_OUTPUT);
    });
  });

  it.each([['a quoted reading', QUOTED], ['a tab before a reading', TABBED]])('a resumed errand step whose arguments were not kept (%s) is not run again', async (_name, text) => {
    const withReading = { url: 'https://example.com/clinic', task: `Book the follow-up. ${text}`, command: { operation: 'click', element_ref: 'e1', intent: 'read' } };
    const plain = { url: 'https://example.com/clinic', task: 'Add the owner\'s phone number to the booking.', command: { operation: 'click', element_ref: 'e1', intent: 'read' } };
    await withHost(async ({ host, ticket, ran, book }) => {
      const t = ticket('errand');
      let n = 0;
      const script = [withReading, withReading, plain];
      const model = (steps: readonly unknown[]): TaskModel => async () => {
        const step = steps[n];
        n += 1;
        const call = step === undefined ? { name: FINISH_TASK, arguments: JSON.stringify({ status: 'done', summary: 'Booked.', findings: [], proposals: [], left: [] }) } : { name: 'browse_act', arguments: JSON.stringify(step) };
        return { response: { text: '', tool_calls: [{ call_id: `c${n}`, ...call }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
      };
      expect(await runTaskAttempt(t, { brain: host, model: model(script), sliceEnd: 0 })).toBe('continue');
      expect(JSON.parse(book.get(t.jobId)!.checkpoint_json!).turns[0]).toMatchObject({ call: { arguments: '{}' }, output: UNKEPT_EFFECT });
      expect(await runTaskAttempt(t, { brain: host, model: model(script), sliceEnd: Date.now() + 60_000 })).toBe('reported');
      expect(ran.filter(name => name === 'browse_act')).toHaveLength(2);
    });
  });

  it.each([['a quoted reading', QUOTED], ['a tab before a reading', TABBED]])('the worker refuses a finish_task with %s; the result in words is the one stored', async (_name, text) => {
    await withHost(async ({ host, ticket, book }) => {
      const t = ticket();
      const outputs = [] as string[];
      const words = { status: 'done', summary: 'Recovery dipped this week.', findings: [{ text: 'Recovery was lower than usual this morning.' }], proposals: [], left: [] };
      const script = [{ status: 'done', summary: 'Recovery dipped this week.', findings: [{ text }], proposals: [], left: [] }, words];
      let n = 0;
      const model: TaskModel = async ({ turns }) => {
        outputs.push(...turns.map(turn => turn.output));
        const args = script[Math.min(n, script.length - 1)]!;
        n += 1;
        return { response: { text: '', tool_calls: [{ call_id: `f${n}`, name: FINISH_TASK, arguments: JSON.stringify(args) }] }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } };
      };
      expect(await runTaskAttempt(t, { brain: host, model, sliceEnd: Date.now() + 60_000 })).toBe('reported');
      expect(outputs.some(output => output.includes('health readings'))).toBe(true);
      expect(JSON.parse(book.get(t.jobId)!.result_json!)).toEqual(words);
    });
  });

  it('a stale ticket from a lapsed attempt rejoining leaves the live attempt\'s call alone', async () => {
    await withHost(async ({ host, ticket, book, clock, hold, ran, log }) => {
      const t1 = ticket('errand');
      await host.claim(t1);
      clock.at += 10 * 60_000;
      book.lapse(new Set());
      const t2 = book.startAttempt(t1.jobId)!;
      expect(t2.attempt).toBe(2);
      expect(await host.claim(t2)).not.toBe('fenced');
      let release!: () => void;
      hold.waiting = new Promise<void>(resolve => { release = resolve; });
      const live = host.tool(t2, call('browse_act'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(await host.claim(t1)).toBe('fenced');
      release();
      expect(await live).not.toBe('fenced');
      expect(ran).toEqual(['browse_act', 'browse_act:done']);
      expect(book.get(t1.jobId)).toMatchObject({ status: 'running', attempt: 2 });
      expect(log.some(entry => entry.hop === 'task_rejoin_fenced')).toBe(false);
    });
  });

  it('a rejoin of the same attempt while its browser step waits in the serial lane fences both: the step never runs twice', async () => {
    await withHost(async ({ host, ticket, book, hold, ran, log }) => {
      const t = ticket('errand');
      await host.claim(t);
      let release!: () => void;
      hold.waiting = new Promise<void>(resolve => { release = resolve; });
      const queued = host.tool(t, call('browse_act'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(await host.claim(t)).toBe('fenced');
      expect(log.some(entry => entry.hop === 'task_rejoin_fenced')).toBe(true);
      const second = host.tool(t, call('browse_act'), CANARIES);
      release();
      expect(await queued).toBe('fenced');
      expect(await second).toBe('fenced');
      expect(ran).toEqual([]);
      expect(book.get(t.jobId)).toMatchObject({ status: 'queued', crashes: 1, lease_token: null, inflight_json: null });
    });
  });

  it('a rejoin of the same attempt while the directory is still being asked fences both: the step never runs twice', async () => {
    await withHost(async ({ host, ticket, book, ran, log, admission }) => {
      const t = ticket('errand');
      await host.claim(t);
      let admit!: () => void;
      admission.waiting = new Promise<void>(resolve => { admit = resolve; });
      const asking = host.tool(t, call('browse_act'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 5));
      const rejoined = await host.claim(t);
      const rejoinFenced = log.some(entry => entry.hop === 'task_rejoin_fenced');
      expect({ rejoined, rejoinFenced }).toEqual({ rejoined: 'fenced', rejoinFenced: true });
      const second = host.tool(t, call('browse_act'), CANARIES);
      admit();
      expect(await asking).toBe('fenced');
      expect(await second).toBe('fenced');
      expect(ran).toEqual([]);
      expect(book.get(t.jobId)).toMatchObject({ status: 'queued', crashes: 1, lease_token: null, inflight_json: null });
    });
  });

  it('a call the directory turned away or could not answer leaves the attempt free to rejoin: nothing stays busy', async () => {
    await withHost(async ({ host, ticket, book, admission }) => {
      const t = ticket('errand');
      await host.claim(t);
      admission.now = 'retry';
      expect(await host.tool(t, call('browse_act'), CANARIES)).toMatchObject({ ok: false, retryable: true });
      expect(host.busy().has(t.jobId)).toBe(false);
      expect(book.lapse(host.busy())).toEqual([]);
      admission.now = 'admitted';
      expect(await host.claim(t)).not.toBe('fenced');
      expect(await host.tool(t, call('browse_act'), CANARIES)).toMatchObject({ ok: true });
    });
    await withHost(async ({ host, ticket, book, admission }) => {
      const t = ticket('errand');
      await host.claim(t);
      admission.now = 'dormant';
      expect(await host.tool(t, call('browse_act'), CANARIES)).toBe('fenced');
      admission.now = 'admitted';
      const next = book.startAttempt(t.jobId)!;
      expect(await host.claim(next)).not.toBe('fenced');
      expect(host.busy().has(t.jobId)).toBe(false);
      expect(await host.tool(next, call('browse_act'), CANARIES)).toMatchObject({ ok: true });
    });
  });

  it('a rejoin while the step is running parks the job as an uncertain effect, and the running step returns nothing', async () => {
    await withHost(async ({ host, ticket, book, browse, ran }) => {
      const t = ticket('errand');
      await host.claim(t);
      browse.ms = 30;
      const running = host.tool(t, call('browse_act'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(await host.claim(t)).toBe('fenced');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect', lease_token: null });
      expect(await running).toBe('fenced');
      expect(ran).toEqual(['browse_act', 'browse_act:done']);
    });
  });

  it('an old attempt\'s slow read still running in the brain does not fence the fresh attempt that replaces it', async () => {
    await withHost(async ({ host, ticket, book, handler }) => {
      const t1 = ticket('reader');
      await host.claim(t1);
      let release!: () => void;
      handler.search = () => new Promise(resolve => { release = () => resolve({ hits: 1 }); });
      const slow = host.tool(t1, call('search_communication'), CANARIES);
      await new Promise(resolve => setTimeout(resolve, 5));
      // The worker's alarm re-fires while it waits on that read: the attempt ends, as designed.
      expect(await host.claim(t1)).toBe('fenced');
      expect(book.get(t1.jobId)).toMatchObject({ status: 'queued', crashes: 1 });
      expect(host.busy().has(t1.jobId)).toBe(false);
      const t2 = book.startAttempt(t1.jobId)!;
      expect(await host.claim(t2)).not.toBe('fenced');
      // The old call still in flight is not the live attempt's, so it does not hold the new attempt's lease open.
      expect(host.busy().has(t1.jobId)).toBe(false);
      release();
      expect(await slow).toBe('fenced');
      expect(book.get(t1.jobId)).toMatchObject({ status: 'running', attempt: 2, crashes: 1 });
    });
  });

  it('at the monthly hard stop a machine job and a task a loop run started are cancelled and fenced; a task the owner asked for runs', async () => {
    await withHost(async ({ host, ticket, ticketFrom, book, ran, log, stopped }) => {
      const running = ticketFrom('loop_a1');
      await host.claim(running);
      stopped.now = true;
      expect(await host.tool(running, call('search_communication'), CANARIES)).toBe('fenced');
      expect(ran).toEqual([]);
      const machine = ticketFrom('machine:health_intake');
      expect(await host.claim(machine)).toBe('fenced');
      for (const id of [running.jobId, machine.jobId]) expect(book.get(id)).toMatchObject({ status: 'cancelled', cancel_reason: 'owner' });
      expect(log.filter(entry => entry.hop === 'task_cancelled').map(entry => entry.code)).toEqual(['spend_hard_stop', 'spend_hard_stop']);
      const asked = ticket('reader');
      expect(await host.claim(asked)).not.toBe('fenced');
      expect(await host.tool(asked, call('search_communication'), CANARIES)).toMatchObject({ ok: true });
    });
  });

  it('a job whose reason to run lapsed is cancelled and fenced at its next call or claim, and runs nothing more', async () => {
    await withHost(async ({ host, ticket, book, ran, log, lapse }) => {
      const t = ticket('reader');
      await host.claim(t);
      expect(await host.tool(t, call('search_communication'), CANARIES)).toMatchObject({ ok: true });
      lapse.now = true;
      expect(await host.tool(t, call('browse_page'), CANARIES)).toBe('fenced');
      expect(ran).toEqual(['search_communication']);
      expect(book.get(t.jobId)).toMatchObject({ status: 'cancelled' });
      expect(log.find(entry => entry.hop === 'task_cancelled')).toMatchObject({ ok: false, code: 'lapsed' });
      const fresh = ticket('reader');
      expect(await host.claim(fresh)).toBe('fenced');
      expect(book.get(fresh.jobId)).toMatchObject({ status: 'cancelled' });
    });
  });

  it('a worker call for an owner the directory no longer admits runs nothing; the job waits in the queue, not counted as a crash', async () => {
    await withHost(async ({ host, ticket, book, ran, released, log, admission }) => {
      const t = ticket('errand');
      await host.claim(t);
      admission.now = 'dormant';
      expect(await host.tool(t, call('browse_act'), CANARIES)).toBe('fenced');
      expect(ran).toEqual([]);
      expect(released).toHaveLength(1);
      expect(book.get(t.jobId)).toMatchObject({ status: 'queued', crashes: 0, lease_token: null, inflight_json: null });
      expect(log.find(entry => entry.hop === 'task_suspended')).toMatchObject({ ok: false, code: 'owner_not_admitted' });
      // Admitted again, the lane's next attempt resumes it.
      admission.now = 'admitted';
      const next = book.startAttempt(t.jobId)!;
      expect(await host.claim(next)).not.toBe('fenced');
      expect(await host.tool(next, call('browse_act'), CANARIES)).toMatchObject({ ok: true });
    });
  });

  it('a worker call when the directory cannot be asked runs nothing and is told to try again; the attempt keeps running', async () => {
    for (const answer of ['retry', 'throws'] as const) {
      await withHost(async ({ host, ticket, book, ran, admission }) => {
        const t = ticket('errand');
        await host.claim(t);
        admission.now = answer;
        expect(await host.tool(t, call('browse_act'), CANARIES)).toMatchObject({ ok: false, retryable: true, code: 'transient' });
        expect(ran).toEqual([]);
        expect(book.get(t.jobId)).toMatchObject({ status: 'running', attempt: 1, inflight_json: null });
      });
    }
  });

  it('suspending an owner\'s running jobs requeues each attempt, and parks one whose effect was in flight', async () => {
    await withHost(async ({ book, ticket }) => {
      const quiet = ticket('reader'), acting = ticket('errand');
      expect(book.beginEffect(acting, { tool: 'browse_act', call_id: 'c1' })).toBe(true);
      expect([...book.suspend()].sort()).toEqual([quiet.jobId, acting.jobId].sort());
      expect(book.get(quiet.jobId)).toMatchObject({ status: 'queued', crashes: 0, lease_token: null });
      expect(book.get(acting.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect' });
      expect(book.suspend()).toEqual([]);
    });
  });

  it('a worker rejoining past its job\'s deadline is parked as out of time, and the trace says so', async () => {
    await withHost(async ({ host, ticket, book, clock, log }) => {
      const t = ticket('reader');
      clock.at = book.get(t.jobId)!.deadline_at + 60 * 60_000;
      expect(await host.claim(t)).toBe('fenced');
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'deadline' });
      expect(log.find(entry => entry.hop === 'task_parked')).toMatchObject({ code: 'deadline' });
    });
  });

  it('a busy job past its deadline still ends: its running call is then fenced', async () => {
    await withHost(async ({ ticket, book, clock }) => {
      const t = ticket('errand');
      clock.at += 2 * 3_600_000;
      expect(book.lapse(new Set([t.jobId]))).toEqual([{ id: t.jobId, parked: true }]);
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'deadline' });
    });
  });

  it('a cancel withdraws the cards its errand raised and fences the attempt; a report leaves them for the owner', async () => {
    await withHost(async ({ host, ticket, book, withdrawn, released }) => {
      const t = ticket('errand');
      await host.claim(t);
      expect(book.cancel(t.jobId, 'owner')).toBe(true);
      host.cancelled(t.jobId);
      expect(withdrawn).toEqual([`task:${t.jobId}`]);
      expect(released).toHaveLength(1);
      const reported = ticket('errand');
      await host.claim(reported);
      await host.report(reported, { kind: 'result', result: { status: 'done', summary: 'A card waits for you.', findings: [], proposals: [], left: [] } }, [], { rounds: 1, costUsd: 0 });
      expect(withdrawn).toEqual([`task:${t.jobId}`]);
    });
  });

  it('an owner message during an errand waits for one browser step at most: the lane yields between steps', async () => {
    await withHost(async ({ host, ticket, ran, serial, browse }) => {
      const t = ticket('errand');
      await host.claim(t);
      browse.ms = 40;
      const errand = (async () => {
        await host.tool(t, call('browse_act'), CANARIES);
        await host.tool(t, call('browse_act'), CANARIES);
      })();
      await new Promise(resolve => setTimeout(resolve, 10));
      const asked = Date.now();
      const answered = await serial(async () => { ran.push('owner_turn'); return Date.now(); });
      await errand;
      expect(ran).toEqual(['browse_act', 'browse_act:done', 'owner_turn', 'browse_act', 'browse_act:done']);
      expect(answered - asked).toBeLessThan(browse.ms * 2);
    });
  });

  it('an attempt lost while an unreplayable step ran parks as an uncertain effect at once, never re-run blind', async () => {
    await withHost(async ({ ticket, book, clock }) => {
      const t = ticket('errand');
      expect(book.beginEffect(t, { tool: 'browse_act', call_id: 'c1' })).toBe(true);
      clock.at += 10 * 60_000;
      expect(book.lapse(new Set())).toEqual([{ id: t.jobId, parked: true }]);
      expect(book.get(t.jobId)).toMatchObject({ status: 'reported', park_reason: 'uncertain_effect', crashes: 1 });
    });
  });

  it('a worker\'s claim carries the owner\'s breaker, and the provider outcomes it sends back are replayed into it in order', async () => {
    await withHost(async ({ host, ticket, health }) => {
      const spend = { rounds: 1, costUsd: 0 };
      const fail = { provider: 'openai', ok: false } as const, served = { provider: 'openai', ok: true } as const;
      health.recordFailure('openai');
      const t = ticket();
      const claim = await host.claim(t);
      expect(claim === 'fenced' ? null : claim.providerHealth).toEqual([{ provider: 'openai', failures: 1, opened_at: null }]);
      // In order: the success clears the first failure, so one failure is left, not three.
      expect(await host.checkpoint(t, 1, [], [], spend, [fail, served, fail])).toBe('ok');
      expect(health.snapshot()).toEqual([{ provider: 'openai', failures: 1, opened_at: null }]);
      // A stale checkpoint (a sequence already written) is not replayed.
      expect(await host.checkpoint(t, 1, [], [], spend, [fail, fail])).toBe('stale');
      expect(health.snapshot()).toEqual([{ provider: 'openai', failures: 1, opened_at: null }]);
      // The unavailable report is the one that matters most: it carries the misses that ended the attempt.
      expect(await host.report(t, { kind: 'unavailable' }, [], spend, [fail, fail])).toBe('deferred');
      expect(health.isOpen('openai')).toBe(true);
      // A late report from the attempt that already ended is fenced, and its outcomes are not replayed.
      expect(await host.report(t, { kind: 'unavailable' }, [], spend, [served])).toBe('fenced');
      expect(health.isOpen('openai')).toBe(true);
    });
  });

  it('a late call from an attempt the brain fenced changes nothing', async () => {
    await withHost(async ({ host, ticket, book, ran }) => {
      const t = ticket();
      await host.claim(t);
      book.cancel(t.jobId, 'owner');
      expect(await host.claim(t)).toBe('fenced');
      expect(await host.tool(t, call('search_communication'), CANARIES)).toBe('fenced');
      expect(await host.checkpoint(t, 1, [], [], { rounds: 1, costUsd: 0 })).toBe('fenced');
      expect(await host.report(t, { kind: 'result', result: { status: 'done', summary: 'x', findings: [], proposals: [], left: [] } }, [], { rounds: 0, costUsd: 0 })).toBe('fenced');
      expect(await host.heartbeat(t)).toBe(false);
      expect(ran).toEqual([]);
    });
  });
});

// Every profile against every tool a worker must never hold: a worker cannot reach the owner, approve or propose for them,
// write or read their memory, hand work on, start or stop tasks, or read health. Read from the tool records, so a tool added
// to one of those groups is covered without editing this list.
describe('a steered task', () => {
  const result = (summary: string) => ({ status: 'done' as const, summary, findings: [], proposals: [], left: [] });
  const finish = (summary: string, id = 'f') => ({ call_id: id, name: FINISH_TASK, arguments: JSON.stringify(result(summary)) });
  type Step = Awaited<ReturnType<TaskModel>>;
  const respond = (calls: { call_id: string; name: string; arguments: string }[]): Step => ({ response: { text: '', tool_calls: calls }, event: { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true } });
  const steer = (book: JobBook, id: string, mode: 'interrupt' | 'enqueue', text: string, key: string) => expect(book.steer(id, { key, text, mode, at: T0 }, null)).toBe('steered');
  const hops = (log: TurnLogEntry[]) => log.map(entry => entry.hop).filter(hop => ['task_attempt_steered', 'task_reported', 'task_checkpoint'].includes(hop));

  it('interrupt: the attempt ends at its next checkpoint, a new attempt resumes from it with the change, and the job reports once under its id', async () => {
    await withHost(async ({ host, ticket, book, log, ran, handler }) => {
      const first = ticket();
      handler.search = async () => { steer(book, first.jobId, 'interrupt', 'Only tables with outdoor seating.', 'turn-2:s1'); return { hits: 2 }; };
      const seen: string[] = [];
      const model: TaskModel = async ({ content, turns }) => { seen.push(content); return turns.length === 0 ? respond([call('search_communication')]) : respond([finish('Two outdoor tables.')]); };
      expect(await runTaskAttempt(first, { brain: host, model, sliceEnd: Infinity })).toBe('fenced');
      const requeued = book.get(first.jobId)!;
      expect(requeued).toMatchObject({ status: 'queued', crashes: 0, lease_token: null, inflight_json: null, park_reason: null });
      expect(jobCheckpoint(requeued).turns.map(turn => turn.call.name)).toEqual(['search_communication']);

      handler.search = undefined;
      const second = book.startAttempt(first.jobId)!;
      expect(second.attempt).toBe(first.attempt + 1);
      expect(await runTaskAttempt(second, { brain: host, model, sliceEnd: Infinity })).toBe('reported');
      expect(seen[0]).not.toContain('outdoor');
      expect(seen[1]).toContain('Only tables with outdoor seating.');
      expect(seen[1]).toMatch(/a correction/);
      expect(book.get(first.jobId)).toMatchObject({ status: 'reported', outcome: 'done', park_reason: null });
      expect(JSON.parse(book.get(first.jobId)!.result_json!)).toMatchObject({ summary: 'Two outdoor tables.' });
      // The trace: one search, the steer at the round's checkpoint, then the resumed attempt's single report.
      expect(ran).toEqual(['search_communication']);
      expect(hops(log)).toEqual(['task_attempt_steered', 'task_reported']);
      expect(log.find(entry => entry.hop === 'task_attempt_steered')).toMatchObject({ job_id: first.jobId, code: 'checkpoint', detail: `attempt=${first.attempt}` });
    });
  });

  it('enqueue: the attempt runs on; its report becomes a new attempt that sees the change and its own draft, and only that one reports', async () => {
    await withHost(async ({ host, ticket, book, log, ran, handler }) => {
      const first = ticket();
      handler.search = async () => { steer(book, first.jobId, 'enqueue', 'Also check if they take walk-ins.', 'turn-2:s1'); return { hits: 2 }; };
      const seen: string[] = [];
      const model: TaskModel = async ({ content, turns }) => {
        seen.push(content);
        if (seen.length === 1) return respond([call('search_communication')]);
        return respond([finish(seen.length === 2 ? 'Two tables found.' : 'Two tables; one takes walk-ins.', `f${seen.length}`)]);
      };
      expect(await runTaskAttempt(first, { brain: host, model, sliceEnd: Infinity })).toBe('fenced');
      // The round that read the mail checkpointed and kept going; only the report turned into a new attempt.
      expect(seen).toHaveLength(2);
      expect(book.get(first.jobId)).toMatchObject({ status: 'queued', result_json: null, outcome: null, crashes: 0 });
      expect(jobCheckpoint(book.get(first.jobId)!).draft).toEqual(result('Two tables found.'));

      handler.search = undefined;
      const second = book.startAttempt(first.jobId)!;
      expect(await runTaskAttempt(second, { brain: host, model, sliceEnd: Infinity })).toBe('reported');
      expect(seen[2]).toContain('Also check if they take walk-ins.');
      expect(seen[2]).toMatch(/an addition/);
      expect(seen[2]).toContain('Two tables found.');
      expect(JSON.parse(book.get(first.jobId)!.result_json!)).toMatchObject({ summary: 'Two tables; one takes walk-ins.' });
      expect(ran).toEqual(['search_communication']);
      expect(hops(log)).toEqual(['task_checkpoint', 'task_attempt_steered', 'task_reported']);
    });
  });

  it('a change made before the attempt claims is shown at the claim and ends nothing: the attempt runs and reports', async () => {
    await withHost(async ({ host, book, log }) => {
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'k-pre', origin: 'tg-1', surface: 'app', brief, dueAt: T0, deadlineAt: T0 + 3_600_000 });
      steer(book, job.id, 'interrupt', 'Only after 8pm.', 'turn-2:s1');
      steer(book, job.id, 'enqueue', 'And the phone number.', 'turn-2:s2');
      const seen: string[] = [];
      const model: TaskModel = async ({ content }) => { seen.push(content); return respond([finish('A table at 9pm, +91 phone on the site.')]); };
      expect(await runTaskAttempt(book.startAttempt(job.id)!, { brain: host, model, sliceEnd: Infinity })).toBe('reported');
      expect(seen[0]).toContain('Only after 8pm.');
      expect(seen[0]).toContain('And the phone number.');
      expect(hops(log)).toEqual(['task_reported']);
      expect(jobCheckpoint(book.get(job.id)!).steers?.every(steer => steer.shown === 1)).toBe(true);
    });
  });

  it('a change made while the task waits on the owner\'s card stays with it, and the resumed attempt is shown it', async () => {
    await withHost(async ({ host, book, ticket }) => {
      const t = ticket('errand');
      steer(book, t.jobId, 'enqueue', 'Book for three, not two.', 'turn-2:s1');
      expect(book.await(t, { approval_id: 'appr-1', call: { call_id: 'c1', name: 'browse_act', arguments: '{}' } })).toBe(true);
      steer(book, t.jobId, 'interrupt', 'Skip the rooftop place.', 'turn-3:s1');
      expect(jobCheckpoint(book.get(t.jobId)!)).toMatchObject({ asked: { approval_id: 'appr-1' }, steers: [{ key: 'turn-2:s1' }, { key: 'turn-3:s1' }] });
      expect(book.resume('appr-1', 'declined')).toBe(true);
      const claim = await host.claim(book.startAttempt(t.jobId)!);
      expect(claim === 'fenced' ? [] : claim.steers?.map(change => change.text)).toEqual(['Book for three, not two.', 'Skip the rooftop place.']);
    });
  });

  it('the draft is not lost: a later attempt that fails, or a job that stops, keeps what the earlier attempt found', async () => {
    await withHost(async ({ book, ticket }) => {
      const failed = ticket();
      steer(book, failed.jobId, 'enqueue', 'Also check walk-ins.', 'turn-2:s1');
      expect(book.report(failed, result('Two tables found.'), { rounds: 1, costUsd: 0 })).toBe('steered');
      const next = book.startAttempt(failed.jobId)!;
      expect(book.claim(next)).not.toBe('fenced');
      expect(book.report(next, { status: 'failed', summary: 'The worker stopped with an error (x).', findings: [], proposals: [], left: [] }, { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(JSON.parse(book.get(failed.jobId)!.result_json!)).toMatchObject({ status: 'partial', summary: 'Two tables found.', left: [expect.stringMatching(/change made after it first finished/)] });

      const stopped = ticket();
      steer(book, stopped.jobId, 'enqueue', 'Also check walk-ins.', 'turn-3:s1');
      expect(book.report(stopped, result('Three tables found.'), { rounds: 1, costUsd: 0 })).toBe('steered');
      expect(book.park(stopped.jobId, 'deadline')).toBe(true);
      expect(parkedApplyText(book.get(stopped.jobId)!)).toContain('Three tables found.');
    });
  });

  it('a steered task that stops says which changes no worker saw; a stop with no change reads as it did before', async () => {
    await withHost(async ({ book, ticket }) => {
      const progress = (text: string) => JSON.parse(/<task_progress>\n(.*)\n<\/task_progress>/s.exec(text)![1]!);
      const t = ticket();
      steer(book, t.jobId, 'enqueue', 'Only places with a terrace.', 'turn-2:s1');
      expect(book.claim(t)).not.toBe('fenced');
      steer(book, t.jobId, 'enqueue', 'Skip the rooftop place.', 'turn-3:s1');
      expect(book.park(t.jobId, 'deadline')).toBe(true);
      const text = parkedApplyText(book.get(t.jobId)!);
      expect(progress(text).changes).toEqual([{ change: 'Only places with a terrace.', worker_saw_it: true }, { change: 'Skip the rooftop place.', worker_saw_it: false }]);
      expect(text).toContain('Name each change Waldo made to it that was not done');

      const plain = ticket();
      expect(book.park(plain.jobId, 'deadline')).toBe(true);
      const unchanged = parkedApplyText(book.get(plain.jobId)!);
      expect(progress(unchanged)).not.toHaveProperty('changes');
      expect(unchanged).not.toContain('Name each change');
    });
  });

  it('a report at or past the deadline, or with a step still recorded in flight, is accepted as partial and names each change it did not do', async () => {
    await withHost(async ({ book, ticket, clock }) => {
      const late = ticket();
      steer(book, late.jobId, 'enqueue', 'Also check walk-ins.', 'turn-2:s1');
      clock.at = book.get(late.jobId)!.deadline_at;
      book.touch(late, null);
      expect(book.report(late, result('Two tables found.'), { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(JSON.parse(book.get(late.jobId)!.result_json!)).toEqual({ ...result('Two tables found.'), status: 'partial', left: ['The change "Also check walk-ins." came too late for this task and was not done.'] });
      expect(book.get(late.jobId)!.outcome).toBe('partial');
      clock.at = T0;
      const acting = ticket('errand');
      steer(book, acting.jobId, 'enqueue', 'Also check walk-ins.', 'turn-3:s1');
      expect(book.beginEffect(acting, { tool: 'browse_act', call_id: 'c1' })).toBe(true);
      expect(book.report(acting, result('Booked view of the form.'), { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(book.get(acting.jobId)).toMatchObject({ status: 'reported', inflight_json: null, outcome: 'partial' });
      expect(JSON.parse(book.get(acting.jobId)!.result_json!).left).toEqual(['The change "Also check walk-ins." came too late for this task and was not done.']);
    });
  });

  it('a failed report keeps its status and still names the change it did not do; a shown change is never named', async () => {
    await withHost(async ({ book, ticket, clock }) => {
      const failed = ticket();
      steer(book, failed.jobId, 'interrupt', 'Only rooftop places.', 'turn-2:s1');
      clock.at = book.get(failed.jobId)!.deadline_at;
      book.touch(failed, null);
      expect(book.report(failed, { status: 'failed', summary: 'Stopped.', findings: [], proposals: [], left: ['Prices'] }, { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(JSON.parse(book.get(failed.jobId)!.result_json!)).toMatchObject({ status: 'failed', left: ['Prices', 'The change "Only rooftop places." came too late for this task and was not done.'] });
      clock.at = T0;
      const shown = ticket();
      steer(book, shown.jobId, 'interrupt', 'Only rooftop places.', 'turn-3:s1');
      expect(book.report(shown, result('Two rooftops.'), { rounds: 1, costUsd: 0 })).toBe('steered');
      const next = book.startAttempt(shown.jobId)!;
      expect(book.claim(next)).not.toBe('fenced');
      expect(book.report(next, result('Two rooftops.'), { rounds: 1, costUsd: 0 })).toBe('accepted');
      expect(JSON.parse(book.get(shown.jobId)!.result_json!)).toEqual(result('Two rooftops.'));
    });
  });

  it('a correction that lands while an approved step resumes ends the attempt with the step kept, raises the taint, and wakes the lane', async () => {
    await withHost(async ({ host, book, ticket, log, handler }) => {
      const t = ticket();
      const step = call('search_communication');
      expect(book.await(t, { approval_id: 'appr-1', call: step })).toBe(true);
      expect(book.resume('appr-1', 'approved')).toBe(true);
      handler.search = async () => { steer(book, t.jobId, 'interrupt', 'Only rooftop places.', 'turn-2:s1'); return { hits: 1 }; };
      expect(await host.claim(book.startAttempt(t.jobId)!)).toBe('fenced');
      const row = book.get(t.jobId)!;
      expect(row).toMatchObject({ status: 'queued', taint: 'external' });
      expect(jobCheckpoint(row).turns.map(turn => turn.call.name)).toEqual(['search_communication']);
      expect(log.filter(entry => entry.hop === 'task_attempt_steered')).toHaveLength(1);
    });
  });

  it('the judge reads a long change cut like the context beside it', async () => {
    await withHost(async ({ book, ticket }) => {
      const t = ticket();
      steer(book, t.jobId, 'interrupt', `Rome. ${'r'.repeat(5_000)}`, 'turn-2:s1');
      const text = watchdogJudgeText(book.get(t.jobId)!, null, [], T0);
      expect(text).toContain('Rome.');
      expect(text).not.toContain('r'.repeat(2_100));
    });
  });

  it('the progress watchdog judges a changed task against its changes, not only the goal it started with', async () => {
    await withHost(async ({ book, ticket }) => {
      const t = ticket();
      steer(book, t.jobId, 'interrupt', 'Rome instead of Paris.', 'turn-2:s1');
      const text = watchdogJudgeText(book.get(t.jobId)!, null, [], T0);
      expect(text).toContain('Rome instead of Paris.');
      expect(text.indexOf('Rome instead of Paris.')).toBeGreaterThan(text.indexOf('Goal:'));
    });
  });

  it('the cancellation fence holds: a cancel after a change drops it with the job, and a change after a cancel writes nothing', async () => {
    await withHost(async ({ book, ticket }) => {
      const t = ticket();
      steer(book, t.jobId, 'interrupt', 'Only rooftop places.', 'turn-2:s1');
      expect(book.cancel(t.jobId, 'owner')).toBe(true);
      expect(book.get(t.jobId)!.checkpoint_json).toBeNull();
      expect(book.steer(t.jobId, { key: 'turn-3:s1', text: 'Any place.', mode: 'interrupt', at: T0 }, null)).toBe('closed');
      expect(book.get(t.jobId)).toMatchObject({ status: 'cancelled', checkpoint_json: null });
      expect(book.checkpoint(t, 1, { turns: [] }, { rounds: 1, costUsd: 0 })).toBe('fenced');
    });
  });

  it('a forget that names a change\'s words cancels the open job and leaves no copy of them', async () => {
    await withHost(async ({ book, ticket }) => {
      const t = ticket();
      steer(book, t.jobId, 'enqueue', 'Also ask about the Mehta anniversary dinner.', 'turn-2:s1');
      const { cancelled } = book.forget(['Mehta anniversary']);
      expect(cancelled).toEqual([t.jobId]);
      expect(JSON.stringify(book.get(t.jobId))).not.toContain('Mehta anniversary');
    });
  });
});

describe('task profiles', () => {
  const names = Object.keys(TOOL_RECORDS) as ToolName[];
  const forbidden: Readonly<Record<string, readonly ToolName[]>> = {
    send: names.filter(name => name.startsWith('send_') || name === 'attach_file'),
    approve: ['propose_action', 'raise_approval', 'execute_action', 'propose_calendar_change', 'propose_google_task_change'],
    // read_tool_output is placed with memory, but a worker's handler reads only what its own attempt stored (tasks/brain.ts).
    // read_memory is a private read a worker may hold (its claims brief points at it); every memory write stays the brain's.
    memory: [...names.filter(name => TOOL_RECORDS[name].brain === 'memory' && name !== 'read_tool_output'), 'remember'],
    delegation: ['delegate_task', 'use_mac'],
    tasks: ['start_task', 'cancel_task'],
    health: [...names.filter(name => TOOL_RECORDS[name].brain === 'health' || TOOL_RECORDS[name].brain === 'phone'), 'get_health'],
  };

  // Whatever list a tool is missing from, a profile can only read: every tool a worker holds is a safe read, except the
  // browser's act step (it stops before a submit, which becomes an owner card) and the code profile's refused tool.
  const MAY_ACT: readonly ToolName[] = ['browse_act', 'execute_code'];
  it.each(Object.keys(TASK_PROFILE_SPECS) as (keyof typeof TASK_PROFILE_SPECS)[])('%s holds only safe reads, beside the browser act step', (profile) => {
    expect(TASK_PROFILE_SPECS[profile].tools.filter(tool => !MAY_ACT.includes(tool) && TOOL_RECORDS[tool].replay.replay !== 'safe_read')).toEqual([]);
  });

  it.each(Object.keys(TASK_PROFILE_SPECS) as (keyof typeof TASK_PROFILE_SPECS)[])('%s holds no send, approve, memory, delegation, task or health tool', (profile) => {
    for (const [group, tools] of Object.entries(forbidden)) {
      expect(tools.length, group).toBeGreaterThan(0);
      expect(TASK_PROFILE_SPECS[profile].tools.filter(tool => tools.includes(tool)), `${profile} ∩ ${group}`).toEqual([]);
    }
  });

  it('read_memory is a private read: a worker holding it and a way out loses the way out under outside instructions, and web never holds it', () => {
    expect(TASK_PROFILE_SPECS.web.tools).not.toContain('read_memory');
    expect(holdsPrivateAndEgress(['read_memory', 'web_search'])).toBe(true);
    expect(TOOL_RECORDS.read_memory.replay.replay).toBe('safe_read');
  });

  // A worker pages its stored large reads. A resumed attempt may call it again freely: it is a safe read, so a crash while
  // it ran never parks the job. Child agents and outside-text turns still go without it.
  it('every worker profile pages stored output with read_tool_output, a safe read that never parks a job', () => {
    for (const profile of ['reader', 'errand'] as const) expect(TASK_PROFILE_SPECS[profile].tools).toContain('read_tool_output');
    expect(MACHINE_READER).toContain('read_tool_output');
    expect(TOOL_RECORDS.read_tool_output.replay.replay).toBe('safe_read');
    expect(unreplayable('read_tool_output')).toBe(false);
    expect(CHILD_READ_TOOLS).not.toContain('read_tool_output');
    expect(OUTSIDE_TEXT_JOB_TOOLS).not.toContain('read_tool_output');
  });
});
