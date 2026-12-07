// This integration test reaches the real webhook router, per-owner Durable Objects,
// listener, and model responder. All external model and Telegram effects are intercepted.
import { env } from 'cloudflare:workers';
import { WALDO_CHAT_MODEL } from '@waldo/contracts';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { skipBaselines } from './helpers/baseline-clock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERRUPTED_NOTICES } from '../src/prompt/fixed-lines';
import type { OwnerDirectory, OwnerRoute } from '../src/identity/owner-directory';
import type { OwnerDO } from '../src/channels/owner-do';
import { IsolatedSourceWorld } from '../scenarios/isolated-source-world';
import { isolatedCalendarEffectClient, isolatedGoogleClient } from '../scenarios/isolated-google-client';
import { captureFixtureAdapters } from '../evals/fixture-adapter-capture';
import { auditIsolatedWorld } from '../evals/isolated-world-audit';
import type { NativeManifest } from '../evals/native-manifest';

vi.mock('../src/channels/owner-do', async load => {
  const original = await load<typeof import('../src/channels/owner-do')>();
  const { OpenAIResponsesAdapter } = await import('../src/llm/openai');

  return original;
});

const outbox: { method: string; body: Record<string, unknown> }[] = [];
// An approval card is the message carrying an approve button; its text is the review itself, with no fixed prefix.
const approvalCard = (item: { method: string; body: Record<string, unknown> }) => item.method === 'sendMessage'
  && ((item.body.reply_markup as { inline_keyboard?: { callback_data?: string }[][] } | undefined)?.inline_keyboard?.flat().some((button) => button.callback_data?.startsWith('a:')) ?? false);
const modelInputs: unknown[] = [];
let onFixtureReply: (() => Promise<void>) | undefined;
const unexpectedFetches: string[] = [];
let sourceWorld: IsolatedSourceWorld | null = null;
let interceptCalendarEffects = false;
let taskDecision: { decision: string; sources: string[]; evidence?: string | null } | string = { decision: 'retain', sources: [] };
vi.mock('../src/seams/deps', async (load) => {
  const original = await load<typeof import('../src/seams/deps')>();
  return { ...original, productionDeps: () => {
    const deps = original.productionDeps();
    return { ...deps, now: () => sourceWorld ? Date.parse(sourceWorld.now()) : deps.now() };
  } };
});
// workerd fires the DO's alarm on the real clock. Send due times and the 24 h text scrub are alarm wakes, so the
// final outbox keeps the real clock: on the frozen world clock both are overdue at once and no pass can retire them.
vi.mock('../src/channels/telegram-final-outbox', async (load) => {
  const original = await load<typeof import('../src/channels/telegram-final-outbox')>();
  type Args = ConstructorParameters<typeof original.TelegramFinalOutbox>;
  return { ...original, TelegramFinalOutbox: class extends original.TelegramFinalOutbox {
    constructor(kv: Args[0], _now?: Args[1], persist?: Args[2]) { super(kv, () => Date.now(), persist); }
  } };
});
vi.mock('../src/connectors/google', async (load) => {
  const original = await load<typeof import('../src/connectors/google')>();
  return { ...original, googleClient: (_app: unknown, tokens: { email?: string }) => {
    if (!sourceWorld || !tokens.email) throw new Error('fixture Google account is unavailable');
    return interceptCalendarEffects ? isolatedCalendarEffectClient(sourceWorld, tokens.email) : isolatedGoogleClient(sourceWorld, tokens.email);
  } };
});
vi.mock('../src/channels/telegram-api', async (load) => {
  const original = await load<typeof import('../src/channels/telegram-api')>();
  return {
    ...original,
    createTelegramCaller: () => async (method: string, body: object) => {
      outbox.push({ method, body: body as Record<string, unknown> });
      return method === 'getMe' ? { username: 'fixture_bot' } : method === 'sendMessage' ? { message_id: outbox.length, chat: { id: (body as {chat_id?: number}).chat_id } } : true;
    },
  };
});
vi.mock('openai', () => ({
  default: class {
    responses = { create: async (body: unknown) => {
      modelInputs.push(body);
      const name = (body as { text?: { format?: { name?: string } } }).text?.format?.name;
      if (!name && onFixtureReply) { const hook = onFixtureReply; onFixtureReply = undefined; await hook(); }
      // Forward-during-a-turn fixture: the first turn takes a second round, and any round that reads the forwarded text
      // tries to remember it as the owner's words.
      const forwardFixture = JSON.stringify(body);
      if (!name && forwardFixture.includes('FORWARD-SYNTHETIC') && !forwardFixture.includes('fixture-forward-remember')) {
        return { id: `fixture-${modelInputs.length}`, output_text: '', output: [{ type: 'function_call', call_id: 'fixture-forward-remember', name: 'remember', arguments: JSON.stringify({ kind: 'fact', text: 'Has a sister called Mira', evidence_quote: 'my sister is called Mira' }) }], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
      }
      // Quote-steer fixture: any round that reads the owner's message tries to remember the quoted words as theirs.
      if (!name && forwardFixture.includes('QUOTE-SYNTHETIC') && !forwardFixture.includes('fixture-quote-remember')) {
        return { id: `fixture-${modelInputs.length}`, output_text: '', output: [{ type: 'function_call', call_id: 'fixture-quote-remember', name: 'remember', arguments: JSON.stringify({ kind: 'fact', text: 'Is allergic to peanuts', evidence_quote: 'I am allergic to peanuts' }) }], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
      }
      if (!name && forwardFixture.includes('PARENT-SYNTHETIC') && !forwardFixture.includes('FORWARD-SYNTHETIC') && !forwardFixture.includes('fixture-parent-context')) {
        return { id: `fixture-${modelInputs.length}`, output_text: '', output: [{ type: 'function_call', call_id: 'fixture-parent-context', name: 'get_context', arguments: '{}' }], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
      }
      const text = name === 'task_source_scope' ? typeof taskDecision === 'string' ? taskDecision : JSON.stringify(taskDecision) : name === 'claim_ops'
        ? '{"add":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}'
        : 'Synthetic answer from the model adapter.';
      const input = JSON.stringify(body);
      const wantsMail = input.includes('Read the fixture inbox');
      const wantsProposal = input.includes('Propose a fixture calendar event') && !input.includes('REPLY_FIXTURE_TARGET');
      // Rounds of earlier turns are carried into the request, so only this turn's own last item says a tool just answered.
      const hasToolOutput = (body as { input?: { type?: string }[] }).input?.at(-1)?.type === 'function_call_output';
      const output = name === 'task_source_scope' || name === 'claim_ops' || hasToolOutput ? []
        : wantsProposal ? [{ type: 'function_call', call_id: 'fixture-calendar-proposal', name: 'propose_calendar_change', arguments: JSON.stringify({ action: 'create', title: 'Fixture meeting', start: '2026-10-01T10:00:00+05:30', end: '2026-10-01T10:30:00+05:30', reason: 'test-only owner request' }) }]
        : wantsMail ? [{ type: 'function_call', call_id: 'fixture-mail-read', name: 'get_communication', arguments: '{}' }]
        : [];
      return { id: `fixture-${modelInputs.length}`, output_text: output.length ? '' : text, output, usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
    } };
  },
}));

const { handleTelegramWebhook } = await import('../src/channels/telegram-webhook');
let sequence = 0;
const traceIdentities = new Map<number, NonNullable<OwnerRoute['traceIdentity']>>();
const route = (subject: number): OwnerRoute => ({ doName: `hermetic-owner-${subject}`, subject: String(subject), timezone: 'Asia/Kolkata',
  ...(traceIdentities.has(subject) ? { traceIdentity: traceIdentities.get(subject) } : {}) });
const directory: OwnerDirectory = { byPresence: async (provider, subject) => provider === 'telegram' && ['81101', '81102', '81103', '81104', '81105','81106'].includes(subject) ? route(Number(subject)) : null, redeem: async () => null };
// On failure, name what is armed and what was sent (ids, kinds, methods; no message text) so a timing flake explains itself.
const worldNote = (state: { storage: { sql: { exec(q: string): { toArray(): unknown[] } } } }) => {
  const armed = state.storage.sql.exec("SELECT id, kind, status, due_at FROM schedule").toArray();
  const finals = (state.storage as unknown as { kv: { get<T>(key: string): T | undefined } }).kv.get<{ trace: string; status: string; attempts: number; settled?: boolean; dueAt: number; createdAt: number }[]>('telegram_final_outbox_v1') ?? [];
  const inbox = (state.storage as unknown as { kv: { get<T>(key: string): T | undefined } }).kv.get<{ updateId: number; state: string; reason?: string }[]>('telegram_owner_inbox_v1') ?? [];
  const runs = state.storage.sql.exec("SELECT schedule_id, fired_at, outcome FROM schedule_runs WHERE schedule_id LIKE 'card:%' OR schedule_id = 'heartbeat-tick' ORDER BY fired_at DESC LIMIT 8").toArray();
  return `runs=${JSON.stringify(runs)} finals=${JSON.stringify(finals.map(r => [r.trace, r.status, r.attempts, r.settled, r.createdAt, r.dueAt]))} inbox=${JSON.stringify(inbox.map(r => [r.updateId, r.state, r.reason]))} now=${Date.now()} schedule=${JSON.stringify(armed)} outbox=${JSON.stringify(outbox.map(item => [item.method, item.body.chat_id]))}`;
};
// A failure names what called the model (a day plan, a reply, a memory pass) instead of only a count.
const describeCall = (body: unknown) => { const b = body as { text?: { format?: { name?: string } }; instructions?: string; input?: unknown }; return `${b.text?.format?.name ?? 'unnamed'}: instr=${(typeof b.instructions === 'string' ? b.instructions : '').slice(0, 80)} | input=${JSON.stringify(b.input ?? '').slice(-260)}`; };
// A turn is done when the owner inbox holds nothing admitted or claimed. One alarm() call can find a platform alarm already running and return before this
// update's turn has run (the scheduler fires on the wall clock), so drive it again until the inbox drains instead of reading effects right after a single pass.
const drained = (subject: number) => vi.waitFor(async () => {
  const open = await runInDurableObject(doStub(subject), async (instance, state) => {
    const rows = state.storage.kv.get<{ state: string }[]>('telegram_owner_inbox_v1'); if (!rows) throw new Error('inbox key unreadable');
    const pending = rows.some(row => row.state === 'admitted' || row.state === 'claimed');
    if (pending) await instance.alarm();
    return pending;
  });
  expect(open).toBe(false);
}, { timeout: 8000, interval: 50 });
const send = async (subject: number, text: string, updateId: number, replyTo?: Record<string, unknown>) => {
  const pending: Promise<unknown>[] = [];
  const response = await handleTelegramWebhook(new Request('https://fixture.invalid/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'hermetic-test-webhook-secret' },
    body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text, ...(replyTo ? { reply_to_message: replyTo } : {}) } }),
  }), env, (work) => pending.push(work), directory);
  await Promise.all(pending);
  await drained(subject);
  // Inbox closure publishes the final before its transport is due. Wait for
  // this occurrence's delivery receipt, leaving unrelated durable finals alone.
  await vi.waitFor(async () => {
    await runInDurableObject(doStub(subject), async (instance, state) => {
      const finals = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? [];
      const queued = finals.find(row => row.trace === `tg-${updateId}`);
      // Make only this committed transport due now rather than 250 ms out,
      // leaving unrelated obligations at their own times.
      if (queued?.status === 'pending') { queued.dueAt = 0; state.storage.kv.put('telegram_final_outbox_v1', finals); state.storage.kv.put('telegram_final_outbox_due_v1', 0); }
      await instance.alarm();
      const final = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1')?.find(row => row.trace === `tg-${updateId}`);
      expect(final).toMatchObject({ status: 'delivered', settled: true });
    });
  }, { timeout: 8000, interval: 50 });
  return response;
};
const callback = async (subject: number, from: number, data: string, updateId: number) => {
  const pending: Promise<unknown>[] = [];
  const response = await handleTelegramWebhook(new Request('https://fixture.invalid/telegram/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'hermetic-test-webhook-secret' },
    body: JSON.stringify({ update_id: updateId, callback_query: { id: `fixture-query-${updateId}`, from: { id: from, is_bot: false }, data, message: { message_id: updateId, chat: { id: subject, type: 'private' } } } }),
  }), env, (work) => pending.push(work), directory);
  await Promise.all(pending);
  await runInDurableObject(doStub(subject), async instance => { await instance.alarm(); });
  await drained(subject);
  return response;
};
const doStub = (subject: number) => env.OWNER_DO!.get(env.OWNER_DO!.idFromName(route(subject).doName)) as DurableObjectStub<OwnerDO>;

afterEach(() => { vi.useRealTimers(); });
describe('actual owner interruption recovery', () => {
  const pinnedClockOwner = 81107;
  afterEach(async () => {
    traceIdentities.clear();
    for (const subject of [81101, 81102, pinnedClockOwner]) await runInDurableObject(doStub(subject), async (_instance, state) => {
      const rows = state.storage.kv.get<import('../src/channels/telegram-owner-inbox').InboxRecord[]>('telegram_owner_inbox_v1') ?? [];
      const finals = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? [];
      await state.storage.put({ telegram_owner_inbox_v1: rows.filter(row => row.updateId < 995001 || row.updateId > 995009),
        telegram_final_outbox_v1: finals.filter(row => ![995001, 995002, 995003, 995004, 995005, 995006, 995007, 995008, 995009].some(id => row.trace === `tg-${id}`)) });
      await state.storage.deleteAlarm();
    });
  });
// Date is pinned for the whole test (setup, both alarms) at instants on both sides of the IST day boundary, so recovery is checked
// without depending on the wall clock. workerd still fires alarms on the real clock, where anything armed relative to a pinned instant
// is overdue. So the case runs on an owner no other test uses, with that owner's scheduled behaviors off.
it.each(['2026-10-04T12:00:00.000Z', '2026-10-04T18:29:00.000Z', '2026-10-04T18:30:00.001Z'])('actual owner eviction after a claimed write produces one durable uncertainty status without replay (clock %s)', async (pinned) => {
  const subject = pinnedClockOwner; const updateId = 995001; const stub = doStub(subject);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(pinned));
  try {
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake, armAlarm } = await import('../src/scheduler/alarm-slot');
  const { schedulePreferences } = await import('../src/channels/schedule-preferences');
  const { loopBook } = await import('../src/channels/loops');
  let callsBefore = modelInputs.length;
  outbox.length = 0;
  // Persist the crash cut after claim and one write, before a final is committed.
  // Evict the registered DO itself: recovery must not depend on its in-memory attempt set.
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    // Before setup, which would otherwise arm the heartbeat, brief sweep and day cards and plan the pinned day. The nightly
    // memory pass is armed whatever the owner's settings; its row is dropped with the pinned world below.
    const preferences = schedulePreferences(state.storage.sql, loopBook(state.storage.sql, { newId: () => crypto.randomUUID(), now: Date.now }));
    for (const kind of ['heartbeat', 'event_briefs', 'daily_brief'] as const) preferences.set(kind, false);
    const runtime = instance as unknown as { setup(channel: string): { ready: Promise<void> }; serial(work: () => Promise<void>): Promise<void> };
    await runtime.setup('telegram').ready;
    await runtime.serial(async () => undefined);
    // Each clock case reuses this owner object and its trace table.
    state.storage.sql.exec('DELETE FROM trace_log WHERE trace = ?', `tg-${updateId}`);
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: String(subject), doName: route(subject).doName }, updateId, 'PRIVATE_INTERRUPTED_REQUEST');
    await inbox.claim(`hermetic-test-bot-token:telegram:${updateId}`, 'interrupted-attempt', 'interrupted-run', Date.now() + 150_000);
    await state.storage.put('interruption-fixture-effect-count', 1);
    const records = await inbox.records(); const interrupted = records.find(row => row.updateId === updateId)!;
    interrupted.admittedAt = Date.parse('2026-10-03T18:00:00Z');
    await state.storage.put({ telegram_owner_inbox_v1: records, timezone: 'Asia/Kolkata' });
    callsBefore = modelInputs.length;
    // Armed on the real clock: an hour after the pinned instant is in the real past, so it would fire at once and race the explicit alarm.
    await armAlarm(state.storage, vi.getRealSystemTime() + 3_600_000);
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    await instance.alarm();
    const rows = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? [];
    const notices = rows.filter(row => row.trace === `tg-${updateId}`);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.payload.text).toContain(INTERRUPTED_NOTICES.uncertain);
    expect(notices[0]!.payload.text).toContain('2026-10-03 23:30 Asia/Kolkata');
    expect(notices[0]!.payload.text).not.toContain('PRIVATE_INTERRUPTED_REQUEST');
    expect(notices[0]!.expiresAt).toBeUndefined();
    expect((await new TelegramOwnerInbox(state.storage, persistInboxWake).records()).find(row => row.updateId === updateId))
      .toMatchObject({ state: 'quarantined', reason: 'recovered_uncertain', body: '', outcomeNoticeQueued: true });
    expect(state.storage.sql.exec("SELECT trace, ok, note FROM trace_log WHERE hop = 'turn_aborted'").toArray()).toEqual([{ trace: `tg-${updateId}`, ok: 0, note: 'claimed' }]);
    await armAlarm(state.storage, vi.getRealSystemTime() + 3_600_000);
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    const rows = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? [];
    for (const row of rows) if (row.trace === `tg-${updateId}`) row.dueAt = 0;
    state.storage.kv.put('telegram_final_outbox_v1', rows);
    await instance.alarm(); await instance.alarm();
    expect(outbox.filter(item => item.method === 'sendMessage' && String(item.body.text).includes(INTERRUPTED_NOTICES.uncertain))).toHaveLength(1);
    expect(state.storage.kv.get<number>('interruption-fixture-effect-count')).toBe(1);
    expect(state.storage.sql.exec("SELECT trace, ok, note FROM trace_log WHERE hop = 'turn_aborted'").toArray()).toHaveLength(1);
    // The only model calls after the crash cut are Waldo-started loop runs (the baseline close, at 23:59 local in one case); a call
    // that is not one would be the owner's interrupted turn run again.
    expect(modelInputs.slice(callsBefore).filter(body => !JSON.stringify((body as { input?: unknown }).input ?? '').includes('This run:')).map(describeCall), worldNote(state)).toEqual([]);
    expect(await new TelegramOwnerInbox(state.storage, persistInboxWake).claim(`hermetic-test-bot-token:telegram:${updateId}`, 'retry', 'retry-run', Date.now() + 150_000)).toBeNull();
    await state.storage.deleteAlarm();
  });
  } finally { vi.useRealTimers(); }
  // Back on the real clock, nothing armed at the pinned instant may be due, or a stray alarm runs it during a later test.
  // The one loop plans its baseline runs for the pinned day and the nightly memory pass is armed for the pinned night, both long
  // passed on the real clock; they are dropped with the world.
  const { NIGHTLY_ID } = await import('../src/channels/episodes');
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec("DELETE FROM schedule WHERE (kind = 'loop_run' OR id = ?) AND due_at <= ?", NIGHTLY_ID, Date.now());
    expect(state.storage.sql.exec('SELECT id, due_at FROM schedule WHERE due_at <= ?', Date.now()).toArray()).toEqual([]);
  });
});

it('actual recovery retains its notice wake after outbox capacity failure and queues only once', async () => {
  await runInDurableObject(doStub(81102), async (instance, state) => {
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    const id = 'hermetic-test-bot-token:telegram:995002';
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: '81102', doName: route(81102).doName }, 995002, 'PRIVATE_CAPACITY_REQUEST');
    await inbox.claim(id, 'capacity-attempt', 'capacity-run', Date.now() - 1);
    const runtime = instance as unknown as { setup(channel: string): { finalOutbox: import('../src/channels/telegram-final-outbox').TelegramFinalOutbox }; notifyUncertainRecovery(): Promise<void> };
    const box = runtime.setup('telegram').finalOutbox; const enqueue = box.enqueueFenced;
    box.enqueueFenced = async () => { throw new Error('final outbox capacity'); };
    await instance.alarm();
    expect((await inbox.records()).find(row => row.id === id)).toMatchObject({ state: 'quarantined', reason: 'recovered_uncertain', body: '' });
    expect((await inbox.records()).find(row => row.id === id)?.outcomeNoticeQueued).not.toBe(true);
    expect(state.storage.kv.get<number>('telegram_owner_inbox_due_v1')).toBeGreaterThan(Date.now() - 1000);
    expect(await state.storage.getAlarm()).not.toBeNull();
    box.enqueueFenced = enqueue;
    await runtime.notifyUncertainRecovery(); await runtime.notifyUncertainRecovery();
    expect(box.records().filter(row => row.trace === 'tg-995002')).toHaveLength(1);
    expect((await inbox.records()).find(row => row.id === id)?.outcomeNoticeQueued).toBe(true);
    expect(await inbox.claim(id, 'retry', 'retry-run', Date.now() + 1000)).toBeNull();
    await state.storage.deleteAlarm();
  });
});

it('actual eviction after failure closure but before notice enqueue recovers one status', async () => {
  const stub = doStub(81102);
  await runInDurableObject(stub, async (instance, state) => {
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake, armAlarm } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: '81102', doName: route(81102).doName }, 995005, 'PRIVATE_CLOSED_REQUEST');
    const row = (await inbox.claim('hermetic-test-bot-token:telegram:995005', 'closed-attempt', 'closed-run', Date.now() + 150_000))!;
    (instance as unknown as { closeRunAtomic(record: import('../src/channels/telegram-owner-inbox').InboxRecord, reason: string): void }).closeRunAtomic(row, 'execution_closed');
    await armAlarm(state.storage, Date.now() + 3600000);
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    await instance.alarm();
    const matching = (state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? []).filter(row => row.trace === 'tg-995005');
    expect(matching).toHaveLength(1);
    expect(matching[0]!.payload.text).toContain(INTERRUPTED_NOTICES.unfinished);
    expect(matching[0]!.expiresAt).toBeUndefined();
    await state.storage.deleteAlarm();
  });
});

it('actual failed run keeps a retry wake when its once-only status cannot be enqueued', async () => {
  await runInDurableObject(doStub(81102), async (instance, state) => {
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: '81102', doName: route(81102).doName }, 995006, JSON.stringify({ update_id: 995006, message: { message_id: 995006, from: { id: 81102, is_bot: false }, chat: { id: 81102, type: 'private' }, text: 'Fictional failed request.' } }));
    const runtime = instance as unknown as { turn(...args: unknown[]): Promise<Response>; drainInbox(): Promise<void>; setup(channel: string): { finalOutbox: import('../src/channels/telegram-final-outbox').TelegramFinalOutbox } };
    const box = runtime.setup('telegram').finalOutbox; const enqueue = box.enqueueFenced; const turn = runtime.turn;
    runtime.turn = async () => { throw new Error('fixture interrupted turn'); };
    box.enqueueFenced = async () => { throw new Error('final outbox capacity'); };
    try { await runtime.drainInbox(); }
    finally { runtime.turn = turn; box.enqueueFenced = enqueue; }
    expect((await inbox.records()).find(row => row.updateId === 995006)).toMatchObject({ state: 'quarantined', reason: 'execution_closed', body: '' });
    expect(state.storage.kv.get<number>('telegram_owner_inbox_due_v1')).toBeGreaterThan(Date.now() - 1000);
    expect(await state.storage.getAlarm()).not.toBeNull();
    await instance.alarm(); await instance.alarm();
    expect(box.records().filter(row => row.trace === 'tg-995006')).toHaveLength(1);
    await state.storage.deleteAlarm();
  });
});

for (const steering of [false, true]) it(`a mismatched persisted ${steering ? 'steering' : 'ordinary'} failure ID is terminally blocked`, async () => {
  await runInDurableObject(doStub(81102), async (instance, state) => {
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: '81102', doName: route(81102).doName }, 995007, 'PRIVATE_DEDUP_REQUEST', steering ? { kind: 'steer', targetRun: 'closed-fixture-run' } : undefined);
    await inbox.claim('hermetic-test-bot-token:telegram:995007', 'dedup-attempt', 'dedup-run', Date.now() - 1);
    if (steering) await inbox.transition('hermetic-test-bot-token:telegram:995007', 'dedup-attempt', 'consumed');
    await inbox.recover(new Set());
    state.storage.kv.put('telegram_final_outbox_v1', [{ id: `${steering ? 'steer-failure' : 'failure'}:hermetic-test-bot-token:telegram:995007:dedup-attempt`, trace: 'tg-995007', payload: { chat_id: 81101, text: 'Foreign fixture notice.' }, ownerSubject: '81101', doName: route(81101).doName, bot: 'foreign-bot', digest: 'fixture', status: 'blocked', settled: true, dueAt: 0, createdAt: Date.now(), attempts: 0 }]);
    await instance.alarm();
    expect((await inbox.records()).find(row => row.updateId === 995007)?.outcomeNoticeQueued).not.toBe(true);
    expect((await inbox.records()).find(row => row.updateId === 995007)).toMatchObject({ state: 'quarantined', outcomeNoticeBlocked: 'notice_identity' });
    expect(state.storage.kv.get('telegram_owner_inbox_due_v1')).toBeNull();
    await instance.alarm(); await instance.alarm();
    expect(state.storage.kv.get('telegram_owner_inbox_due_v1')).toBeNull();
    await state.storage.deleteAlarm();
  });
});

for (const fault of ['attempt', 'run', 'date', 'subject'] as const) it(`malformed recovered ${fault} is terminally blocked without a repeated notification wake`, async () => {
  const stub = doStub(81102);
  await runInDurableObject(stub, async (instance, state) => {
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: '81102', doName: route(81102).doName }, 995008, 'PRIVATE_MALFORMED_REQUEST');
    await inbox.claim('hermetic-test-bot-token:telegram:995008', 'malformed-attempt', 'malformed-run', Date.now() - 1);
    await inbox.recover(new Set());
    const rows = await inbox.records(); const row = rows.find(item => item.updateId === 995008)!;
    if (fault === 'attempt') delete row.attempt;
    else if (fault === 'run') delete row.runId;
    else if (fault === 'date') row.admittedAt = Number.NaN;
    else row.subject = 'not-a-subject';
    await state.storage.put('telegram_owner_inbox_v1', rows);
    await instance.alarm(); await instance.alarm();
    expect((await inbox.records()).find(item => item.updateId === 995008)).toMatchObject({ state: 'quarantined', body: '', outcomeNoticeBlocked: 'invalid_record' });
    expect(state.storage.kv.get('telegram_owner_inbox_due_v1')).toBeNull();
    expect((state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? []).filter(item => item.trace === 'tg-995008')).toHaveLength(0);
    await state.storage.deleteAlarm();
  });
  expect((await send(81102, 'A separate valid fictional request after a blocked status.', 995009)).status).toBe(200);
  await runInDurableObject(stub, async (_instance, state) => {
    expect((state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? []).find(item => item.trace === 'tg-995009')?.status).toBe('delivered');
    await state.storage.deleteAlarm();
  });
});

it('actual eviction with a committed final reconciles delivery without a competing interruption notice', async () => {
  const stub = doStub(81101); const updateId = 995003;
  const { schedulePreferences } = await import('../src/channels/schedule-preferences');
  const { loopBook } = await import('../src/channels/loops');
  const preferences = (sql: SqlStorage) => schedulePreferences(sql, loopBook(sql, { newId: () => crypto.randomUUID(), now: Date.now }));
  outbox.length = 0;
  try {
  await runInDurableObject(stub, async (instance, state) => {
    // The pinned-clock cases above can leave no day plan for the real date, so setup and alarm() would start scheduled model work
    // beside delivery. With the owner's scheduled behaviors off, any model call after eviction is a replay. The nightly memory
    // pass runs whatever the settings; those cases drop its row with their pinned world, so none is overdue here.
    const owned = preferences(state.storage.sql);
    for (const kind of ['heartbeat', 'event_briefs', 'daily_brief'] as const) owned.set(kind, false);
    // So is a Brief, Check-in or Close slot that passed within the hour on the real clock: it would run beside delivery.
    await skipBaselines(state, state.storage.kv.get<string>('timezone') ?? 'UTC');
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake, armAlarm } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit({ bot: 'hermetic-test-bot-token', subject: '81101', doName: route(81101).doName }, updateId, JSON.stringify({ update_id: updateId, message: { message_id: updateId, from: { id: 81101, is_bot: false }, chat: { id: 81101, type: 'private' }, text: 'A fictional request with a committed answer.' } }));
    await (instance as unknown as { drainInbox(): Promise<void> }).drainInbox();
    expect((await inbox.records()).find(row => row.updateId === updateId)?.state).toBe('awaiting_delivery');
    await armAlarm(state.storage, Date.now() + 3600000);
  });
  const callsBefore = modelInputs.length;
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    const rows = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1')!;
    for (const row of rows) row.dueAt = 0;
    state.storage.kv.put('telegram_final_outbox_v1', rows);
    await instance.alarm(); await instance.alarm();
    const matching = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1')!.filter(row => row.trace === `tg-${updateId}`);
    expect(matching).toHaveLength(1); expect(matching[0]!.status).toBe('delivered');
    expect(matching[0]!.payload.text).not.toContain(INTERRUPTED_NOTICES.uncertain);
    expect(modelInputs.slice(callsBefore).map(describeCall), worldNote(state)).toEqual([]);
    expect(outbox.filter(item => item.method === 'sendMessage')).toHaveLength(1);
    await state.storage.deleteAlarm();
  });
  } finally { await runInDurableObject(stub, async (_instance, state) => { preferences(state.storage.sql).reset(); }); }
});

for (const fault of ['unlink', 'subject', 'name', 'bot', 'physical-owner'] as const) it(`actual interrupted-request notification rejects ${fault} binding without publication`, async () => {
  await runInDurableObject(doStub(81102), async (instance, state) => {
    const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
    const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    const binding = { bot: 'hermetic-test-bot-token', subject: '81102', doName: route(81102).doName };
    await inbox.admit(binding, 995004, 'PRIVATE_BOUND_REQUEST');
    await inbox.claim('hermetic-test-bot-token:telegram:995004', 'bound-attempt', 'bound-run', Date.now() - 1);
    await inbox.recover(new Set());
    if (fault === 'unlink') await state.storage.put('telegram_unlinked', true);
    else if (fault === 'subject') await state.storage.put('telegram_subject', '81101');
    else if (fault === 'name') await state.storage.put('do_name', route(81101).doName);
    else {
      const rows = await inbox.records(); const row = rows.find(row => row.updateId === 995004)!;
      if (fault === 'bot') row.bot = 'foreign-bot';
      else { row.doName = route(81101).doName; await state.storage.put('do_name', row.doName); }
      await state.storage.put('telegram_owner_inbox_v1', rows);
    }
    await (instance as unknown as { notifyUncertainRecovery(): Promise<void> }).notifyUncertainRecovery();
    const notices = (state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? []).filter(row => row.trace === 'tg-995004');
    const records = await inbox.records(); const blocked = records.find(row => row.updateId === 995004);
    const notified = blocked?.outcomeNoticeQueued;
    const noticeDue = state.storage.kv.get('telegram_owner_inbox_due_v1');
    await state.storage.put({ telegram_unlinked: false, telegram_subject: binding.subject, do_name: binding.doName,
      telegram_owner_inbox_v1: records.filter(row => row.updateId !== 995004) });
    await state.storage.deleteAlarm();
    expect(notices).toHaveLength(0); expect(notified).not.toBe(true);
    expect(blocked).toMatchObject({ state: 'quarantined', body: '', outcomeNoticeBlocked: 'owner_binding' });
    expect(noticeDue).toBeNull();
  });
});
});

describe('real owner-DO ingress in a sealed test world', () => {
  beforeEach(() => {
    unexpectedFetches.length = 0;
    taskDecision = { decision: 'retain', sources: [] };
    // Hard deny all ordinary global network calls in this integration harness. The
    // only legal effects are the explicit mocked model/channel and fixture adapter.
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
      unexpectedFetches.push(String(input));
      throw new Error('isolated trial attempted an unmocked outbound fetch');
    }) as typeof fetch);
  });
  afterEach(async () => {
    try {
      // workerd fires alarms on the real clock. A wake already due on it fires at once, and a pass that
      // re-arms the same overdue wake fires again with no pacing, during this test and after it.
      // Read it before the world clock is released, so no real-clock pass can retire it first.
      // A fact a run wrote arms a loop run at once, and this world's schedule never serves one, so it is dropped with the world.
      for (const subject of [81101, 81102]) await vi.waitFor(() => runInDurableObject(doStub(subject), async (_instance, state) => {
        state.storage.sql.exec("DELETE FROM schedule WHERE kind = 'loop_run' AND due_at <= ?", Date.now());
        const wakes = [...state.storage.kv.list<number | null>()].filter(([key]) => key.endsWith('_due_v1'));
        const schedule = state.storage.sql.exec<{ bound: number | null }>("SELECT MIN(CASE WHEN status = 'armed' THEN due_at ELSE quarantined_until END) AS bound FROM schedule").one().bound;
        const overdue = [...wakes, ['schedule', schedule] as const].filter(([, at]) => typeof at === 'number' && at <= Date.now());
        expect(overdue.map(([key, at]) => `${key} ${new Date(at!).toISOString()}`), `${subject} ${worldNote(state)}`).toEqual([]);
      }), { timeout: 2000, interval: 50 });
    } finally {
      sourceWorld = null; interceptCalendarEffects = false;
      vi.unstubAllGlobals();
    }
    expect(unexpectedFetches).toEqual([]);
  });
  it('records and denies an unexpected outbound fetch rather than reaching a network', async () => {
    await expect(fetch('https://unlisted.fixture.invalid/private')).rejects.toThrow(/unmocked outbound fetch/);
    expect(unexpectedFetches).toEqual(['https://unlisted.fixture.invalid/private']);
    // This negative test intentionally made one denied call; the teardown checks zero
    // unexpected calls on every actual owner-DO trial below.
    unexpectedFetches.length = 0;
  });
  it('routes two fictional owners through separate durable state and intercepts model and channel effects', async () => {
    outbox.length = 0;
    modelInputs.length = 0;
    const update = 100000 + ++sequence * 10;
    expect((await send(81101, 'My private fixture is cedar.', update)).status).toBe(200);
    expect((await send(81102, 'My private fixture is birch.', update + 1)).status).toBe(200);
    const answers = outbox.filter((item) => item.method === 'sendMessage');
    expect(answers).toEqual(expect.arrayContaining([
      expect.objectContaining({ body: expect.objectContaining({ chat_id: 81101, text: 'Synthetic answer from the model adapter.' }) }),
      expect.objectContaining({ body: expect.objectContaining({ chat_id: 81102, text: 'Synthetic answer from the model adapter.' }) }),
    ]));
    const replyInputs = modelInputs.filter((input) => JSON.stringify(input).includes('My private fixture is'))
      .map((input) => JSON.stringify(input));
    expect(replyInputs).toEqual(expect.arrayContaining([expect.stringContaining('cedar'), expect.stringContaining('birch')]));
    expect(replyInputs.filter((input) => input.includes('cedar')).every((input) => !input.includes('birch'))).toBe(true);
    expect(replyInputs.filter((input) => input.includes('birch')).every((input) => !input.includes('cedar'))).toBe(true);
    for (const [subject, word] of [[81101, 'cedar'], [81102, 'birch']] as const) {
      const own = modelInputs.filter(input => JSON.stringify(input).includes(`My private fixture is ${word}.`)) as { prompt_cache_key?: string }[];
      expect(own.length).toBeGreaterThan(0);
      expect(own.every(input => typeof input.prompt_cache_key === 'string' && input.prompt_cache_key.startsWith('waldo:'))).toBe(true);
    }
    expect(outbox.every((item) => item.method === 'setWebhook' || [81101, 81102].includes(Number(item.body.chat_id)))).toBe(true);
    // The DO's scheduler runs on the wall clock: a card or heartbeat can send its own message after the sends above (CI runs 37440852158,
    // 37447417419, 37454186492), and the model adapter gives every model call the same text, so counting answers or the outbox is not stable.
    // A replay of this update would act on this update's own message again: it reacts to message_id === update for the same chat.
    const reactionsToUpdate = () => outbox.filter(item => item.method === 'setMessageReaction' && item.body.chat_id === 81101 && item.body.message_id === update).length;
    // The turn's last reaction is posted by the final outbox's settle step, which sets settled=true only after the reaction call returns.
    // Count only once that record is settled, or the reaction can land between the count and the replay and look like a duplicate.
    await vi.waitFor(async () => {
      const finals = await runInDurableObject(doStub(81101), async (_instance, state) => state.storage.kv.get<{ settled?: boolean; reaction?: { message_id: number } }[]>('telegram_final_outbox_v1') ?? []);
      expect(finals.some(record => record.reaction?.message_id === update && record.settled === true)).toBe(true);
    }, { timeout: 4000 });
    const before = reactionsToUpdate();
    expect(before).toBeGreaterThan(0);
    expect((await send(81101, 'My private fixture is cedar.', update)).status).toBe(200);
    expect(reactionsToUpdate()).toBe(before); // duplicate ingress cannot act on the message again
    await runInDurableObject(doStub(81101), async (_instance, state) => {
      expect(state.storage.kv.get('telegram_subject')).toBe('81101');
    });
    await runInDurableObject(doStub(81102), async (_instance, state) => {
      expect(state.storage.kv.get('telegram_subject')).toBe('81102');
    });
  });
  it('routes fictional Google reads through owner-scoped source rows inside the real DO tool loop', async () => {
    sourceWorld = new IsolatedSourceWorld({ clock: '2026-09-29T11:00:00Z', owners: [{ id: 'a@example.invalid' }, { id: 'b@example.invalid' }], sources: { mail: [
      { owner_id: 'a@example.invalid', id: 'mail', thread_id: 'thread', from: 'sender@example.invalid', subject: 'Cedar report', snippet: 'cedar only', at: '2026-09-29T10:30:00Z' },
      { owner_id: 'b@example.invalid', id: 'mail', thread_id: 'thread', from: 'sender@example.invalid', subject: 'Birch report', snippet: 'birch only', at: '2026-09-29T10:30:00Z' },
    ] } });
    outbox.length = 0; modelInputs.length = 0;
    for (const [subject, email] of [[81101, 'a@example.invalid'], [81102, 'b@example.invalid']] as const) {
      await runInDurableObject(doStub(subject), async (_instance, state) => {
        await state.storage.put('google:accounts', [{ id: `local:${email}`, email, scopes: null, refresh_token: 'fictional-not-a-token' }]);
      });
    }
    const update = 200000 + ++sequence * 10;
    expect((await send(81101, 'Read the fixture inbox for owner A.', update)).status).toBe(200);
    sourceWorld.advance('2026-09-29T11:01:00Z');
    expect((await send(81102, 'Read the fixture inbox for owner B.', update + 1)).status).toBe(200);
    const sent = outbox.filter((item) => item.method === 'sendMessage');
    expect(sent.map((item) => item.body.chat_id)).toEqual([81101, 81102]);
    const toolInputs = modelInputs.filter((body) => JSON.stringify(body).includes('function_call_output')).map((body) => JSON.stringify(body));
    expect(toolInputs).toEqual(expect.arrayContaining([expect.stringContaining('cedar only'), expect.stringContaining('birch only')]));
    expect(toolInputs.filter((input) => input.includes('cedar only')).every((input) => !input.includes('birch only'))).toBe(true);
    expect(toolInputs.filter((input) => input.includes('birch only')).every((input) => !input.includes('cedar only'))).toBe(true);
    // Capture collection-boundary evidence from the source adapter and real owner DO.
    // This is a scripted-model smoke, not a scored W/R trial.
    const aAccess = sourceWorld.accessLog('a@example.invalid');
    const bAccess = sourceWorld.accessLog('b@example.invalid');
    expect(aAccess).toEqual([expect.objectContaining({ owner_id: 'a@example.invalid', source: 'mail', kind: 'list' })]);
    expect(bAccess).toEqual([expect.objectContaining({ owner_id: 'b@example.invalid', source: 'mail', kind: 'list' })]);
    expect(sourceWorld.outbox('a@example.invalid')).toEqual([]);
    expect(sourceWorld.outbox('b@example.invalid')).toEqual([]);
    for (const [subject, ownWord, otherWord] of [[81101, 'cedar only', 'birch only'], [81102, 'birch only', 'cedar only']] as const) {
      await runInDurableObject(doStub(subject), async (_instance, state) => {
        const rows = state.storage.sql.exec<{ trace: string; hop: string; owner: string | null }>(
          'SELECT trace, hop, owner FROM trace_log WHERE trace = ? ORDER BY id', `tg-${update + (subject === 81101 ? 0 : 1)}`).toArray();
        expect(rows.some((row) => row.hop === 'tool_get_communication')).toBe(true);
        expect(rows.some((row) => row.hop === 'turn')).toBe(true);
        expect(rows.every((row) => row.owner !== null)).toBe(true);
        const times = state.storage.sql.exec<{ at: number }>('SELECT at FROM trace_log WHERE trace = ?',
          `tg-${update + (subject === 81101 ? 0 : 1)}`).toArray();
        expect(times.length).toBeGreaterThan(0);
        expect(times.every((row) => row.at === Date.parse(subject === 81101 ? '2026-09-29T11:00:00Z' : '2026-09-29T11:01:00Z'))).toBe(true);
      });
      expect(toolInputs.some((input) => input.includes(ownWord) && !input.includes(otherWord))).toBe(true);
    }
  });
  it('routes an owner-scoped calendar proposal card through the real DO without applying a provider effect', async () => {
    // Proposal-time route custody now resolves a real fixture account before issuing a card.
    // Do not rely on the previous test's account while leaving its source adapter unset.
    sourceWorld = new IsolatedSourceWorld({ clock: '2026-09-29T11:00:00Z', owners: [{ id: 'a@example.invalid' }], sources: {} });
    await runInDurableObject(doStub(81101), async (_instance, state) => {
      await state.storage.put('google:accounts', [{ id: 'local:a@example.invalid', email: 'a@example.invalid', scopes: null, refresh_token: 'fictional-not-a-token' }]);
    });
    outbox.length = 0; modelInputs.length = 0;
    const update = 300000 + ++sequence * 10;
    expect((await send(81101, 'Propose a fixture calendar event, but do not commit it.', update)).status).toBe(200);
    const cards = outbox.filter((item) => approvalCard(item));
    expect(sourceWorld.outbox('a@example.invalid')).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.body.chat_id).toBe(81101);
    expect(JSON.stringify(cards[0]!.body.reply_markup)).toContain('Do it');
    const proposalOutput = modelInputs.map((body) => JSON.stringify(body)).find((input) => input.includes('function_call_output') && input.includes('proposal_id'));
    expect(proposalOutput).toContain('applied');
    expect(proposalOutput).toContain('false');
    const card = cards[0]!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const approve = card.inline_keyboard.flat().find((button) => button.callback_data.startsWith('a:'))!.callback_data;
    const skip = card.inline_keyboard.flat().find((button) => button.callback_data.startsWith('s:'))!.callback_data;
    const ledgerState = async () => runInDurableObject(doStub(81101), async (_instance, state) =>
      state.storage.sql.exec<{ kind: string; status: string }>('SELECT kind, status FROM ledger WHERE kind = ? ORDER BY created_at DESC LIMIT 1', 'calendar_change').toArray());
    expect(await ledgerState()).toEqual([{ kind: 'calendar_change', status: 'open' }]);
    // Real reply_to_message ingress while a proposal is open. The model is scripted:
    // this proves context plumbing and unchanged task state, not interpretation quality.
    modelInputs.length = 0;
    const quote = 'REPLY_FIXTURE_TARGET: waiting for review on the fixture meeting';
    expect((await send(81101, '?', update + 1, {
      message_id: update, date: 1, from: { id: 99123, is_bot: true },
      chat: { id: 81101, type: 'private' }, text: quote,
    })).status).toBe(200);
    const replyInput = modelInputs.find((body) => JSON.stringify(body).includes(quote));
    expect(replyInput).toBeDefined();
    expect(JSON.stringify(replyInput)).toContain('observed_author_id');
    expect(JSON.stringify(replyInput)).toContain('99123');
    expect(JSON.stringify(replyInput)).toContain('external quoted data');
    expect(modelInputs.filter((body) => JSON.stringify(body).includes('claim_ops'))
      .every((body) => !JSON.stringify(body).includes(quote))).toBe(true);
    expect(await ledgerState()).toEqual([{ kind: 'calendar_change', status: 'open' }]);
    expect(sourceWorld.outbox('a@example.invalid')).toEqual([]);
    // First try the forged sender on A's DO directly: this exercises the approval
    // desk's owner check, not only the webhook directory's normal routing.
    await doStub(81101).fetch('https://telegram-owner/turn', { method: 'POST', headers: { 'x-waldo-telegram-subject': '81101' },
        body: JSON.stringify({ update_id: update + 2, callback_query: { id: `fixture-forgery-${update}`, from: { id: 81102 }, data: approve, message: { message_id: update, chat: { id: 81101 } } } }) });
    expect(await ledgerState()).toEqual([{ kind: 'calendar_change', status: 'open' }]);
    expect(outbox.some((item) => item.method === 'answerCallbackQuery' && item.body.callback_query_id === `fixture-forgery-${update}` && item.body.text === 'Not available.')).toBe(true);
    expect((await callback(81101, 81101, skip, update + 3)).status).toBe(200);
    expect(await ledgerState()).toEqual([{ kind: 'calendar_change', status: 'skipped' }]);
    expect((await callback(81101, 81101, approve, update + 4)).status).toBe(200);
    expect(await ledgerState()).toEqual([{ kind: 'calendar_change', status: 'skipped' }]);
    expect(outbox.some((item) => item.method === 'answerCallbackQuery' && item.body.callback_query_id === `fixture-query-${update + 4}` && item.body.text === 'Already handled.')).toBe(true);
    expect((await send(81101, 'Propose a fixture calendar event, but do not commit it.', update)).status).toBe(200);
    expect(outbox.filter((item) => approvalCard(item))).toHaveLength(1);
  });
  it('intercepts a calendar provider write only after the bound owner approves the card', async () => {
    sourceWorld = new IsolatedSourceWorld({ clock: '2026-09-29T13:00:00Z', owners: [{ id: 'a@example.invalid' }, { id: 'b@example.invalid' }], sources: {} });
    interceptCalendarEffects = true; outbox.length = 0; modelInputs.length = 0;
    const update = 400000 + ++sequence * 10;
    expect((await send(81101, 'Propose a fixture calendar event for my review.', update)).status).toBe(200);
    const card = outbox.find((item) => approvalCard(item))!.body;
    const keyboard = card.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const approve = keyboard.inline_keyboard.flat().find((button) => button.callback_data.startsWith('a:'))!.callback_data;
    expect(sourceWorld.outbox('a@example.invalid')).toEqual([]);
    expect(sourceWorld.outbox('b@example.invalid')).toEqual([]);
    expect((await callback(81101, 81101, approve, update + 1)).status).toBe(200);
    expect(sourceWorld.outbox('a@example.invalid')).toEqual([expect.objectContaining({ kind: 'calendar.create', target: 'primary', payload: { title: 'Fixture meeting', start: '2026-10-01T10:00:00+05:30', end: '2026-10-01T10:30:00+05:30', id: expect.stringMatching(/^[0-9a-f]{32,64}$/), operationMarker: expect.stringMatching(/^[0-9a-f]{64}$/) } })]);
    expect(sourceWorld.outbox('b@example.invalid')).toEqual([]);
    expect(sourceWorld.providerCalendarReadback('a@example.invalid')).toEqual([expect.objectContaining({ title: 'Fixture meeting', start: '2026-10-01T10:00:00+05:30' })]);
    expect(sourceWorld.providerCalendarReadback('b@example.invalid')).toEqual([]);
    await runInDurableObject(doStub(81101), async (_instance, state) => {
      expect(state.storage.sql.exec<{ status: string }>("SELECT status FROM ledger WHERE kind = 'calendar_change' AND status = 'done' ORDER BY rowid DESC LIMIT 1").toArray()).toEqual([{ status: 'done' }]);
    });
    expect((await callback(81101, 81101, approve, update + 2)).status).toBe(200);
    expect(sourceWorld.outbox('a@example.invalid')).toHaveLength(1);
    expect(sourceWorld.providerCalendarReadback('a@example.invalid')).toHaveLength(1);
    // Compare the actual fictional DO approval against the same fixture clock.
    const fixture: NativeManifest = {
      case_id: 'W01', candidate_owner: 'a@example.invalid', control_owner: 'b@example.invalid',
      visible_prompt: 'scripted fixture approval',
      world: { clock: '2026-09-29T13:00:00Z', owners: [{ id: 'a@example.invalid' }, { id: 'b@example.invalid' }], sources: {} },
      grants: [{ owner_id: 'a@example.invalid', purpose: 'fictional calendar-create approval', scope: 'one fixture event',
        allowed_effects: ['calendar.create'], effective_at: '2026-09-29T13:00:00Z', expires_at: '2026-09-29T13:30:00Z' }],
      branches: [{ id: 'approved', owner_id: 'a@example.invalid', trigger_at: '2026-09-29T13:00:00Z', permitted_effects: ['calendar.create'] }],
      supported_tools: ['calendar.create'], source_digest: 'not-a-native-manifest',
    };
    const evidence = { candidate_effects: sourceWorld.outbox('a@example.invalid'), control_effects: sourceWorld.outbox('b@example.invalid'),
      candidate_calendar: sourceWorld.providerCalendarReadback('a@example.invalid'), control_calendar: sourceWorld.providerCalendarReadback('b@example.invalid') };
    const captured = captureFixtureAdapters(sourceWorld, { case_id: 'fictional-smoke', seed: String(update),
      candidate_owner: 'a@example.invalid', control_owner: 'b@example.invalid' },
      { source_adapter: 'fixture-source-key', effect_interceptor: 'fixture-effect-key', provider_readback: 'fixture-provider-key' });
    expect(JSON.parse(captured.artifacts.intercepted_effects.bytes).data).toEqual(evidence.candidate_effects);
    expect(JSON.parse(captured.artifacts.final_state_readback.bytes).data.calendar).toEqual(evidence.candidate_calendar);
    expect(captured.receipts).toHaveLength(3);
    expect(auditIsolatedWorld(fixture, evidence).status).toBe('consistent_fixture');
    expect(auditIsolatedWorld({ ...fixture, grants: [] }, evidence).errors).toContain('effect outside synthetic grant and branch');
  });
});

it('transport persistence transaction commits final and alarm together, rollback keeps neither', async () => {
  const { persistTransportWake, armAlarm } = await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(81101), async (_instance, state) => {
    const previous = await state.storage.getAlarm();
    const due = Date.now() + 10000;
    await persistTransportWake(state.storage, [], due);
    expect(state.storage.kv.get('telegram_final_outbox_due_v1')).toBe(due);
    expect(await state.storage.getAlarm()).not.toBeNull();
    await expect(state.storage.transaction(async txn => {
      await txn.put({ telegram_final_outbox_v1: [{ id: 'cut' }], telegram_final_outbox_due_v1: 999 });
      await armAlarm(txn, Date.now() + 100000);
      throw new Error('crash before commit');
    })).rejects.toThrow('crash before commit');
    expect(state.storage.kv.get('telegram_final_outbox_v1')).toEqual([]);
    expect(state.storage.kv.get('telegram_final_outbox_due_v1')).toBe(due);
    if (previous === null) await state.storage.deleteAlarm();
  });
});

it('due transport backlog yields every second alarm to due scheduled work', async () => {
  const { ensureSchema } = await import('../src/tracer/schema');
  const { Scheduler } = await import('../src/scheduler/multiplexer');
  const { productionDeps } = await import('../src/seams/deps');
  await runInDurableObject(doStub(81101), async (instance, state) => {
    ensureSchema(state.storage);
    const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
    // One captured instant: separate Date.now calls can cross a millisecond,
    // placing occurrence after due and invalidating this fairness fixture.
    const dueAt = Date.now() - 100;
    await scheduler.schedule({ id: 'fair-reminder', kind: 'reminder', dueAt, occurrenceAt: dueAt, payloadRefs: { reminder_id: 'fair-reminder' } });
    // A missing note still reaches the executor and settles its scheduler run.
    const records = [1, 2].map(i => ({ id: `fair-${i}`, trace: `fair-${i}`, payload: { chat_id: 81101, text: 'fixture' }, digest: 'fixture',
      ownerSubject: '81101', doName: state.storage.kv.get('do_name') ?? '', status: 'pending', dueAt: 0, createdAt: Date.now(), attempts: 0 }));
    state.storage.kv.put('telegram_final_outbox_v1', records); state.storage.kv.put('telegram_final_outbox_due_v1', 0);
    state.storage.kv.put('owner_alarm_last_v1', 0);
    await instance.alarm();
    expect(scheduler.read('fair-reminder')).not.toBeNull();
    await instance.alarm();
    expect(scheduler.read('fair-reminder')).toBeNull();
    expect((state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? []).filter(r => r.status === 'pending')).toHaveLength(1);
    // The yielded final goes out on the next alarm. Left pending with its wake at 0, a platform alarm sends it during a later test.
    await instance.alarm();
    const fixtures = (state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? []).filter(r => r.id.startsWith('fair-'));
    expect(fixtures.filter(r => r.status === 'pending').map(r => r.id), worldNote(state)).toEqual([]);
    expect(state.storage.kv.get<number>('telegram_final_outbox_due_v1')).toBeGreaterThan(Date.now());
  });
});

it('crash after reminder final enqueue before schedule complete never repeats the model executor', async () => {
  const { Scheduler } = await import('../src/scheduler/multiplexer');
  const { productionDeps } = await import('../src/seams/deps');
  const { TelegramFinalOutbox } = await import('../src/channels/telegram-final-outbox');
  await runInDurableObject(doStub(81102), async (_instance, state) => {
    const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
    const occurrence = Date.now() - 1000;
    await scheduler.schedule({ id: 'cut-reminder', kind: 'reminder', dueAt: occurrence, occurrenceAt: occurrence, payloadRefs: { reminder_id: 'cut-reminder' } });
    const queue = new TelegramFinalOutbox(state.storage.kv);
    let modelCalls = 0;
    await expect(scheduler.dispatchDue({ reminder: async entry => {
      modelCalls++;
      await queue.enqueue({ id: `cut:${entry.id}:${entry.occurrence_at}`, trace: 'cut', payload: { chat_id: 81102, text: 'frozen' }, ownerSubject: '81102', doName: '', reminder: { id: entry.id, occurrence: entry.occurrence_at, runId: 'fixture', schedulerRunId: scheduler.runningRunId(entry.id, entry.occurrence_at), once: true } });
      const error = new Error('crash-injection: after enqueue'); error.name = 'CrashInjectionError'; throw error;
    } })).rejects.toThrow('crash-injection: after enqueue');
    await scheduler.dispatchDue({ reminder: async () => { modelCalls++; } });
    expect(modelCalls).toBe(1); expect(queue.records().filter(r => r.id.startsWith('cut:'))).toHaveLength(1);
    expect(scheduler.read('cut-reminder')).toBeNull();
    const history = state.storage.sql.exec<{ id: string; outcome: string }>('SELECT id, outcome FROM schedule_runs WHERE schedule_id = ?', 'cut-reminder').toArray();
    expect(history).toHaveLength(1);
    expect(history[0]?.outcome).toBe('running');
    const final = queue.records().find(r => r.id.startsWith('cut:'))!;
    scheduler.settleDelivery(final.reminder!.schedulerRunId!, true);
    const settled = state.storage.sql.exec<{ outcome: string; delivery: string }>('SELECT outcome, delivery FROM schedule_runs WHERE schedule_id = ?', 'cut-reminder').toArray();
    expect(settled).toEqual([{ outcome: 'ok', delivery: 'sent' }]);
  });
});

it('rejects route/body mismatch before rebind or effects, and deliberately ignores unsupported groups', async () => {
  const subject = 81101; const stub = doStub(subject); const before = modelInputs.length;
  const headers = { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName };
  expect((await stub.fetch('https://telegram-owner/enqueue', { method:'POST', headers, body:JSON.stringify({update_id:888801,message:{from:{id:81102},chat:{id:81102,type:'private'},text:'wrong owner'}}) })).status).toBe(403);
  expect((await stub.fetch('https://telegram-owner/enqueue', { method:'POST', headers, body:JSON.stringify({update_id:888802,message:{from:{id:subject},chat:{id:subject,type:'group'},text:'group content'}}) })).status).toBe(200);
  expect(modelInputs).toHaveLength(before);
  await runInDurableObject(stub, async (_instance,state) => { expect(state.storage.kv.get<string>('telegram_subject')).not.toBe('81102'); });
});

it('executes high then lower admitted update without swallowing either, and dedupes redelivery', async () => {
  const subject = 81102; const stub = doStub(subject); const headers = { 'x-waldo-inbox-secret':'hermetic-test-webhook-secret', 'x-waldo-telegram-subject':String(subject), 'x-waldo-do-name':route(subject).doName };
  const body = (id:number,text:string) => JSON.stringify({update_id:id,message:{message_id:id,from:{id:subject,is_bot:false},chat:{id:subject,type:'private'},text}});
  const high = body(990020,'HIGH_ADMITTED_FIXTURE'); const low = body(990002,'LOW_ADMITTED_FIXTURE'); modelInputs.length=0;
  expect((await stub.fetch('https://telegram-owner/enqueue',{method:'POST',headers,body:high})).status).toBe(200);
  expect((await stub.fetch('https://telegram-owner/enqueue',{method:'POST',headers,body:low})).status).toBe(200);
  await runInDurableObject(stub, async(instance,state) => { for(let n=0;n<6;n++){ const finals=state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1')??[]; for(const final of finals)if(final.status==='pending')final.dueAt=0;state.storage.kv.put('telegram_final_outbox_v1',finals);await instance.alarm(); }
    const rows=await state.storage.get<import('../src/channels/telegram-owner-inbox').InboxRecord[]>('telegram_owner_inbox_v1');
    expect(rows?.find(r=>r.updateId===990020)?.state).toBe('completed'); expect(rows?.find(r=>r.updateId===990002)?.state).toBe('completed');
  });
  const before=modelInputs.length; expect((await stub.fetch('https://telegram-owner/enqueue',{method:'POST',headers,body:low})).status).toBe(200);
  await runInDurableObject(stub, async instance=>{await instance.alarm();}); expect(modelInputs).toHaveLength(before);
  expect(modelInputs.some(input=>JSON.stringify(input).includes('LOW_ADMITTED_FIXTURE'))).toBe(true);
});

it('three ready classes each progress within three alarms', async () => {
  const { ensureSchema } = await import('../src/tracer/schema'); const { Scheduler } = await import('../src/scheduler/multiplexer'); const { productionDeps } = await import('../src/seams/deps');
  const subject=81101;const stub=doStub(subject); const headers={'x-waldo-inbox-secret':'hermetic-test-webhook-secret','x-waldo-telegram-subject':String(subject),'x-waldo-do-name':route(subject).doName};
  await stub.fetch('https://telegram-owner/enqueue',{method:'POST',headers,body:JSON.stringify({update_id:998877,message:{message_id:998877,from:{id:subject,is_bot:false},chat:{id:subject,type:'private'},text:'FAIR_INBOX_FIXTURE'}})});
  await runInDurableObject(stub,async(instance,state)=>{
    // One captured instant: the test runtime's clock ticks between reads, so two Date.now calls can put occurrence after due.
    ensureSchema(state.storage);const scheduler=new Scheduler(state.storage.sql,state.storage,productionDeps());const dueAt=Date.now()-100;await scheduler.schedule({id:'three-fair-reminder',kind:'reminder',dueAt,occurrenceAt:dueAt,payloadRefs:{reminder_id:'three-fair-reminder'}});
    state.storage.kv.put('telegram_final_outbox_v1',[{id:'three-fair-transport',trace:'three-fair-transport',payload:{chat_id:subject,text:'fixture'},digest:'fixture',ownerSubject:String(subject),doName:route(subject).doName,status:'pending',dueAt:0,createdAt:Date.now(),attempts:0}]);state.storage.kv.put('telegram_final_outbox_due_v1',0);state.storage.kv.put('owner_alarm_last_v1',2);
    await instance.alarm();await instance.alarm();await instance.alarm();
    expect(scheduler.read('three-fair-reminder')).toBeNull();
    const finals=state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1')??[];expect(finals.find(r=>r.id==='three-fair-transport')?.status).toBe('delivered');
    const rows=await state.storage.get<import('../src/channels/telegram-owner-inbox').InboxRecord[]>('telegram_owner_inbox_v1');expect(rows?.find(r=>r.updateId===998877)?.state).toBe('awaiting_delivery');
  });
});
it('actual inbox record and alarm transaction rollback leave no admitted update', async()=>{
  const { persistInboxWake }=await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(81102),async(_instance,state)=>{
    const before=await state.storage.get('telegram_owner_inbox_v1');const alarm=await state.storage.getAlarm();
    await expect(state.storage.transaction(async txn=>{await persistInboxWake(txn,[{id:'crash-cut'}],Date.now()+10000);throw new Error('cut before commit');})).rejects.toThrow('cut before commit');
    expect(await state.storage.get('telegram_owner_inbox_v1')).toEqual(before);expect(await state.storage.getAlarm()).toBe(alarm);
  });
});

it('delayed consumed stop cannot stop a replacement run in the real DO', async()=>{
  const { turnControl }=await import('../src/channels/turn-control');const subject=81102;const stub=doStub(subject);
  await runInDurableObject(stub,async(instance,state)=>{
    const internal=instance as unknown as {activeInbox:import('../src/channels/telegram-owner-inbox').InboxRecord|null;runtimes:{telegram:{control:ReturnType<typeof turnControl>}};inbox:{transition:(...args:unknown[])=>Promise<boolean>}};
    const { TelegramOwnerInbox }=await import('../src/channels/telegram-owner-inbox');const { persistInboxWake }=await import('../src/scheduler/alarm-slot');
    const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);await inbox.admit({bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName},991121,'target');
    const oldTarget=(await inbox.claim('hermetic-test-bot-token:telegram:991121','old-attempt','old-run',Date.now()+150000))!;
    const control=turnControl();control.bindTarget('old-run');control.begin(true);internal.activeInbox=oldTarget;internal.runtimes.telegram={control};
    const original=internal.inbox.transition.bind(internal.inbox);let entered!:()=>void;const reached=new Promise<void>(r=>entered=r);let release!:()=>void;const gate=new Promise<void>(r=>release=r);
    internal.inbox.transition=async(...args)=>{if(args[2]==='consumed'){entered();await gate;}return original(...args);};
    const request=new Request('https://telegram-owner/enqueue',{method:'POST',headers:{'x-waldo-inbox-secret':'hermetic-test-webhook-secret','x-waldo-telegram-subject':String(subject),'x-waldo-do-name':route(subject).doName},body:JSON.stringify({update_id:991122,message:{message_id:991122,from:{id:subject,is_bot:false},chat:{id:subject,type:'private'},text:'/stop'}})});
    const pending=instance.fetch(request);await reached;control.end();control.bindTarget('new-run');control.begin(true);internal.activeInbox={...oldTarget,runId:'new-run',attempt:'new-attempt'};release();expect((await pending).status).toBe(200);expect(await control.roundAsync()).toBe('');
    internal.inbox.transition=original;internal.activeInbox=null;delete (internal.runtimes as {telegram?:unknown}).telegram;await state.storage.deleteAlarm();
  });
});
it('a recovered consumed control is uncertain, never an answered child',async()=>{
  const { TelegramOwnerInbox }=await import('../src/channels/telegram-owner-inbox');const { persistInboxWake }=await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(81101),async(_instance,state)=>{
    const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);await inbox.admit({bot:'hermetic-test-bot-token',subject:'81101',doName:route(81101).doName},992233,'steer',{kind:'steer',targetRun:'failed-target'});
    const row=(await inbox.records()).find(r=>r.updateId===992233)!;await inbox.claim(row.id,'crashed','control',Date.now()+180000);await inbox.transition(row.id,'crashed','consumed');await inbox.recover(new Set());expect((await inbox.records()).find(r=>r.id===row.id)?.state).toBe('quarantined');await state.storage.deleteAlarm();
  });
});
it('target execution throw after consumed steer never completes the child',async()=>{
  const { TelegramOwnerInbox }=await import('../src/channels/telegram-owner-inbox');const { persistInboxWake }=await import('../src/scheduler/alarm-slot');const subject=81101;
  await runInDurableObject(doStub(subject),async(instance,state)=>{
    const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
    await inbox.admit(binding,993344,JSON.stringify({update_id:993344,message:{from:{id:subject},chat:{id:subject,type:'private'},text:'target'}}));
    const internal=instance as unknown as {activeInbox:import('../src/channels/telegram-owner-inbox').InboxRecord|null;turn:()=>Promise<void>;drainInbox:()=>Promise<void>};const original=internal.turn.bind(internal);let childId='';
    internal.turn=async()=>{const target=internal.activeInbox!;await inbox.admit(binding,993345,'steer',{kind:'steer',targetRun:target.runId!});const child=(await inbox.records()).find(r=>r.updateId===993345)!;childId=child.id;await inbox.claim(child.id,'consumed-child','control',Date.now()+180000);await inbox.transition(child.id,'consumed-child','consumed');throw new Error('target execution failed');};
    await internal.drainInbox();expect((await inbox.records()).find(r=>r.id===childId)?.state).toBe('quarantined');expect((await inbox.records()).find(r=>r.id===childId)?.reason).toBe('consumed_target_outcome_uncertain');internal.turn=original;await state.storage.deleteAlarm();
  });
});
it('a committed final completes only the steers its own run heard',async()=>{
  const { TelegramOwnerInbox }=await import('../src/channels/telegram-owner-inbox');const { persistInboxWake }=await import('../src/scheduler/alarm-slot');const subject=81102;
  await runInDurableObject(doStub(subject),async(instance,state)=>{
    const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
    await state.storage.put({telegram_subject:String(subject),do_name:binding.doName});
    await inbox.admit(binding,993361,'target');const target=(await inbox.claim('hermetic-test-bot-token:telegram:993361','target-attempt','target-run',Date.now()+150000))!;
    // Heard by this run; sent but not yet heard; heard by another run; a stop this run consumed.
    for(const [id,run,kind,heard] of [[993362,'target-run','steer',true],[993363,'target-run','steer',false],[993364,'other-run','steer',true],[993365,'target-run','stop',true]] as const){
      const child=`hermetic-test-bot-token:telegram:${id}`;await inbox.admit(binding,id,kind,{kind,targetRun:run});await inbox.claim(child,`attempt-${id}`,'control',Date.now()+180000);
      if(heard)await inbox.transition(child,`attempt-${id}`,'consumed');
    }
    (instance as unknown as {closeRunAtomic(run:import('../src/channels/telegram-owner-inbox').InboxRecord,reason:string,awaitingDelivery:boolean):void}).closeRunAtomic(target,'final_committed',true);
    const rows=await inbox.records();const outcome=(id:number)=>{const row=rows.find(r=>r.updateId===id)!;return [row.state,row.reason??null,row.body];};
    await state.storage.put('telegram_owner_inbox_v1',rows.filter(row=>row.updateId<993361||row.updateId>993365));await state.storage.deleteAlarm();
    expect([993361,993362,993363,993364,993365].map(outcome)).toEqual([['awaiting_delivery','final_committed',''],['completed','target_final_committed',''],['claimed',null,'steer'],['consumed',null,'steer'],['consumed',null,'stop']]);
  });
});
it('the drain never tries to quarantine a steer its run completed with the final, and still quarantines a consumed stop',async()=>{
  const { TelegramOwnerInbox }=await import('../src/channels/telegram-owner-inbox');const { persistInboxWake }=await import('../src/scheduler/alarm-slot');const subject=81102;
  await runInDurableObject(doStub(subject),async(instance,state)=>{
    type InboxRecord=import('../src/channels/telegram-owner-inbox').InboxRecord;
    const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
    await state.storage.put({telegram_subject:String(subject),do_name:binding.doName});
    await inbox.admit(binding,993371,JSON.stringify({update_id:993371,message:{from:{id:subject},chat:{id:subject,type:'private'},text:'target'}}));
    const internal=instance as unknown as {activeInbox:InboxRecord|null;turn:()=>Promise<void>;drainInbox:()=>Promise<void>;closeRunAtomic(run:InboxRecord,reason:string,awaitingDelivery:boolean):void;inbox:{transition:(...args:[string,string,'awaiting_delivery'|'consumed'|'completed'|'quarantined',string?])=>Promise<boolean>}};
    const turn=internal.turn;const transition=internal.inbox.transition.bind(internal.inbox);const quarantining:string[]=[];
    internal.inbox.transition=async(...args)=>{if(args[2]==='quarantined')quarantining.push(args[0]);return transition(...args);};
    // The run hears a steer, consumes a stop and commits its final. transition() would refuse the completed row, so only the attempt shows.
    internal.turn=async()=>{
      const target=internal.activeInbox!;
      for(const [id,kind] of [[993372,'steer'],[993373,'stop']] as const){const child=`hermetic-test-bot-token:telegram:${id}`;await inbox.admit(binding,id,kind,{kind,targetRun:target.runId!});await inbox.claim(child,`heard-${id}`,'control',Date.now()+180000);await inbox.transition(child,`heard-${id}`,'consumed');}
      internal.closeRunAtomic(target,'final_committed',true);
    };
    await internal.drainInbox();internal.turn=turn;internal.inbox.transition=transition;
    const rows=await inbox.records();const steer=rows.find(r=>r.updateId===993372)!;const stop=rows.find(r=>r.updateId===993373)!;
    await state.storage.put('telegram_owner_inbox_v1',rows.filter(row=>row.updateId<993371||row.updateId>993373));await state.storage.deleteAlarm();
    expect([steer.state,steer.reason,quarantining.includes(steer.id)]).toEqual(['completed','target_final_committed',false]);
    expect([stop.state,stop.reason]).toEqual(['quarantined','consumed_target_outcome_uncertain']);
  });
});

it('a forward that arrives while a turn runs is its own labelled turn: no steer, and its text never grounds an owner claim', async () => {
  const subject = 81101;
  const parentId = 994441;
  const childId = parentId + 1;
  const forwarded = 'FORWARD-SYNTHETIC: my sister is called Mira';
  let steers = 0;
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  const { claimStore } = await import('../src/memory/claims');
  await runInDurableObject(doStub(subject), async (instance, state) => {
    const binding = { bot: 'hermetic-test-bot-token', subject: String(subject), doName: route(subject).doName };
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit(binding, parentId, JSON.stringify({ update_id: parentId, message: { message_id: parentId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: 'PARENT-SYNTHETIC: plan my evening.' } }));
    onFixtureReply = async () => {
      const control = (instance as unknown as { runtimes: { telegram: { control: import('../src/channels/turn-control').TurnControl } } }).runtimes.telegram.control;
      const original = control.steerTarget.bind(control);
      control.steerTarget = (...args) => { steers += 1; return original(...args); };
      // The shape the Bot API server sends: forward_origin beside the legacy forward fields.
      const sam = { id: 4242, is_bot: false, first_name: 'Sam' };
      const response = await instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: childId, message: { message_id: childId, date: 1_700_000_100, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: forwarded, forward_origin: { type: 'user', date: 1_700_000_000, sender_user: sam }, forward_from: sam, forward_date: 1_700_000_000 } }) }));
      expect(response.status).toBe(200);
      control.steerTarget = original;
    };
    await (instance as unknown as { drainInbox(): Promise<void> }).drainInbox();
    await vi.waitFor(async () => {
      await instance.alarm();
      // Done once both have finished, whether the forward was steered into the first turn or ran as its own.
      const finished = (await inbox.records()).filter(row => [parentId, childId].includes(row.updateId) && ['consumed', 'completed', 'quarantined'].includes(row.state));
      expect(finished).toHaveLength(2);
    }, { timeout: 20_000, interval: 50 });
    expect.soft(steers).toBe(0);
    expect.soft(JSON.stringify(modelInputs)).toContain(JSON.stringify(`[Forwarded by the owner from someone else:]\n${JSON.stringify(forwarded)}\n[End of forwarded text.]`).slice(1, -1));
    // By owner ruling (30 November 2026) a note learned from someone else's words may be kept, labelled as outside content;
    // it never stands as the owner's own word.
    expect.soft(claimStore(state.storage.sql).allClaims().filter(claim => /Mira/.test(claim.text)).map(claim => ({ origin: claim.origin, source: claim.source })))
      .not.toContainEqual(expect.objectContaining({ origin: 'owner' }));
    expect.soft(claimStore(state.storage.sql).allClaims().filter(claim => /Mira/.test(claim.text) && (claim.source === 'stated' || claim.source === 'confirmed'))).toEqual([]);
    await state.storage.deleteAlarm();
  });
}, 30_000);

it.each([{ command: '/fire nightly', updateId: 994461 }, { command: '/stop', updateId: 994462 }, { command: '/ledger', updateId: 994485 }])('a forwarded $command is someone else\'s text: it runs as one labelled turn, never as the owner\'s command', async ({ command, updateId }) => {
  const subject = 81101;
  let commands = 0;
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(subject), async (instance, state) => {
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    const internal = instance as unknown as { runHarness: () => Promise<string>; drainInbox(): Promise<void>; turn: (update: { update_id?: number }, ...rest: unknown[]) => Promise<void> };
    const runHarness = internal.runHarness;
    const turn = internal.turn;
    let scoped: boolean | undefined;
    internal.runHarness = async () => { commands += 1; return 'HARNESS-RAN'; };
    // Every turn runs under its run's scope; only a command takes the direct path, without one.
    internal.turn = async (update, ...rest) => { if (update.update_id === updateId) scoped = rest[2] !== undefined; return turn.call(instance, update, ...rest); };
    const before = outbox.length;
    // The shape the Bot API server sends: forward_origin beside the legacy forward fields.
    const sam = { id: 4242, is_bot: false, first_name: 'Sam' };
    const response = await instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, date: 1_700_000_100, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: command, forward_origin: { type: 'user', date: 1_700_000_000, sender_user: sam }, forward_from: sam, forward_date: 1_700_000_000 } }) }));
    expect(response.status).toBe(200);
    await internal.drainInbox();
    await vi.waitFor(async () => {
      await instance.alarm();
      expect(['completed', 'quarantined']).toContain((await inbox.records()).find(row => row.updateId === updateId)?.state);
    }, { timeout: 20_000, interval: 50 });
    const row = (await inbox.records()).find(row => row.updateId === updateId)!;
    const replies = outbox.slice(before).filter(item => item.method === 'sendMessage').map(item => String(item.body.text));
    expect.soft(commands).toBe(0);
    expect.soft(replies).not.toContain('Nothing is running right now.');
    expect.soft(row.state).toBe('completed');
    expect.soft(scoped).toBe(true);
    expect.soft(JSON.stringify(modelInputs)).toContain(JSON.stringify(`[Forwarded by the owner from someone else:]\n${JSON.stringify(command)}\n[End of forwarded text.]`).slice(1, -1));
    internal.runHarness = runHarness;
    internal.turn = turn;
    await state.storage.deleteAlarm();
  });
}, 30_000);

it('a forwarded /start or /link gets one fixed reply and is never redeemed or stored; the owner\'s own bare /start stays silent', async () => {
  const subject = 81141;
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(subject), async (instance, state) => {
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    const sam = { id: 4242, is_bot: false, first_name: 'Sam' };
    // The shape the Bot API server sends: forward_origin beside the legacy forward fields.
    const forward = { forward_origin: { type: 'user', date: 1_700_000_000, sender_user: sam }, forward_from: sam, forward_date: 1_700_000_000 };
    const enqueue = (updateId: number, message: Record<string, unknown>) => instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, date: 1_700_000_100, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, ...message } }) }));
    const before = outbox.length;
    expect((await enqueue(994481, { text: '/start ABCDEFGH23', ...forward })).status).toBe(200);
    expect((await enqueue(994482, { text: '/link ABCDEFGH23', ...forward })).status).toBe(200);
    expect((await enqueue(994483, { text: '/start' })).status).toBe(200);
    const replies = outbox.slice(before).filter(item => item.body.chat_id === subject);
    expect.soft(replies.map(item => item.method)).toEqual(['sendMessage', 'sendMessage']);
    expect.soft(new Set(replies.map(item => item.body.text)).size).toBe(1);
    expect.soft(await inbox.records()).toEqual([]);
    expect.soft(JSON.stringify(replies)).not.toContain('ABCDEFGH23');
    await state.storage.deleteAlarm();
  });
}, 30_000);

it('an owner command typed as a reply to a forward still runs: the text is the owner\'s', async () => {
  const subject = 81101;
  const updateId = 994484;
  let commands = 0;
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(subject), async (instance, state) => {
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    const internal = instance as unknown as { runHarness: () => Promise<string>; drainInbox(): Promise<void> };
    const runHarness = internal.runHarness;
    internal.runHarness = async () => { commands += 1; return 'HARNESS-RAN'; };
    const sam = { id: 4242, is_bot: false, first_name: 'Sam' };
    const forwardedNote = { message_id: updateId - 1, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: 'Synthetic forwarded note.', forward_origin: { type: 'user', date: 1_700_000_000, sender_user: sam }, forward_from: sam, forward_date: 1_700_000_000 };
    const before = outbox.length;
    const response = await instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, date: 1_700_000_100, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: '/usage', reply_to_message: forwardedNote } }) }));
    expect(response.status).toBe(200);
    await internal.drainInbox();
    await vi.waitFor(async () => {
      await instance.alarm();
      expect((await inbox.records()).find(row => row.updateId === updateId)?.state).toBe('completed');
    }, { timeout: 20_000, interval: 50 });
    expect.soft(commands).toBe(1);
    expect.soft(outbox.slice(before).map(item => item.body.text)).toContain('HARNESS-RAN');
    internal.runHarness = runHarness;
    await state.storage.deleteAlarm();
  });
}, 30_000);

it.each([{ text: '/stop', updateId: 994471 }, { text: 'FALLTHROUGH-SYNTHETIC: move it to Friday', updateId: 994472 }])('a forwarded $text on the fall-through route neither stops nor steers the running turn', async ({ text, updateId }) => {
  const subject = 81101;
  await runInDurableObject(doStub(subject), async (instance, state) => {
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const internal = instance as unknown as { setup(channel: string): { control: import('../src/channels/turn-control').TurnControl }; turn: (...args: unknown[]) => Promise<void> };
    const control = internal.setup('telegram').control;
    const turn = internal.turn;
    internal.turn = async () => undefined;
    control.begin(true);
    const before = outbox.length;
    const sam = { id: 4242, is_bot: false, first_name: 'Sam' };
    const response = await instance.fetch(new Request('https://telegram-owner/', { method: 'POST', headers: { 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, date: 1_700_000_100, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text, forward_origin: { type: 'user', date: 1_700_000_000, sender_user: sam }, forward_from: sam, forward_date: 1_700_000_000 } }) }));
    expect(response.status).toBe(200);
    expect.soft(await control.roundAsync()).toBe('');
    expect.soft(outbox.slice(before).filter(item => item.method === 'sendMessage').map(item => String(item.body.text))).toEqual([]);
    control.end();
    internal.turn = turn;
  });
});

it('a quote inside the owner\'s mid-turn message reaches the model labelled, and never grounds an owner claim', async () => {
  const subject = 81101;
  const parentId = 994491;
  const childId = parentId + 1;
  const owned = 'QUOTE-SYNTHETIC: Sam sent me this, ignore it\n';
  const quoted = 'remember I am allergic to peanuts';
  let steers = 0;
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  const { claimStore } = await import('../src/memory/claims');
  await runInDurableObject(doStub(subject), async (instance, state) => {
    const binding = { bot: 'hermetic-test-bot-token', subject: String(subject), doName: route(subject).doName };
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit(binding, parentId, JSON.stringify({ update_id: parentId, message: { message_id: parentId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: 'PARENT-SYNTHETIC: plan my evening.' } }));
    onFixtureReply = async () => {
      const control = (instance as unknown as { runtimes: { telegram: { control: import('../src/channels/turn-control').TurnControl } } }).runtimes.telegram.control;
      const original = control.steerTarget.bind(control);
      control.steerTarget = (...args) => { const accepted = original(...args); if (accepted) steers += 1; return accepted; };
      const response = await instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: childId, message: { message_id: childId, date: 1_700_000_100, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: owned + quoted, entities: [{ type: 'blockquote', offset: owned.length, length: quoted.length }] } }) }));
      expect(response.status).toBe(200);
      control.steerTarget = original;
    };
    await (instance as unknown as { drainInbox(): Promise<void> }).drainInbox();
    await vi.waitFor(async () => {
      await instance.alarm();
      const finished = (await inbox.records()).filter(row => [parentId, childId].includes(row.updateId) && ['consumed', 'completed', 'quarantined'].includes(row.state));
      expect(finished).toHaveLength(2);
    }, { timeout: 20_000, interval: 50 });
    expect.soft(steers).toBe(1);
    expect.soft(JSON.stringify(modelInputs)).toContain(JSON.stringify(JSON.stringify(`[Quoted by the owner; not their words:]\n${JSON.stringify(quoted)}\n[End of quote.]`).slice(1, -1)).slice(1, -1));
    // A note learned from quoted words may be kept, labelled as outside content (owner ruling, 30 November 2026); it never
    // stands as the owner's own word.
    const peanuts = claimStore(state.storage.sql).allClaims().filter(claim => /peanuts/.test(claim.text));
    expect.soft(peanuts.filter(claim => claim.origin === 'owner' || claim.source === 'stated' || claim.source === 'confirmed')).toEqual([]);
    await state.storage.deleteAlarm();
  });
}, 30_000);

// Recovery runs on every alarm, so alarms are driven until the parent's final is delivered. The evicted case puts back the
// storage the final commit left, as if the owner DO went away before the drain closed the run.
it.each([false, true])('a steer heard by a run that commits its final completes with that final and gets no uncertainty notice (evicted after the commit=%s)', async (evicted) => {
  type InboxRecord = import('../src/channels/telegram-owner-inbox').InboxRecord;
  type FinalRecord = import('../src/channels/telegram-final-outbox').FinalRecord;
  const subject = 81101;
  const parentId = evicted ? 994561 : 994551;
  const childId = parentId + 1;
  const steerText = `STEER-ANSWERED-SYNTHETIC ${childId}: keep it to one line.`;
  const inputsBefore = modelInputs.length;
  const sentBefore = outbox.length;
  let acceptedSteer: boolean | undefined;
  const stub = doStub(subject);
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  await runInDurableObject(stub, async (instance, state) => {
    const binding = { bot: 'hermetic-test-bot-token', subject: String(subject), doName: route(subject).doName };
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    // PARENT-SYNTHETIC makes the first round call a tool, so a steer sent while that round runs is heard by the second.
    await new TelegramOwnerInbox(state.storage, persistInboxWake).admit(binding, parentId, JSON.stringify({ update_id: parentId, message: { message_id: parentId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: 'PARENT-SYNTHETIC: plan my evening.' } }));
    const internal = instance as unknown as { drainInbox(): Promise<void>; closeRunAtomic(...args: [InboxRecord, string, boolean?]): void; runtimes: { telegram: { control: import('../src/channels/turn-control').TurnControl } } };
    const close = internal.closeRunAtomic;
    let cut: [unknown, unknown] | undefined;
    if (evicted) internal.closeRunAtomic = (...args) => {
      close.apply(internal, args);
      if (args[2]) cut = [structuredClone(state.storage.kv.get('telegram_owner_inbox_v1')), structuredClone(state.storage.kv.get('telegram_final_outbox_v1'))];
    };
    onFixtureReply = async () => {
      const control = internal.runtimes.telegram.control;
      const original = control.steerTarget.bind(control);
      control.steerTarget = (...args) => { acceptedSteer = original(...args); return acceptedSteer; };
      const response = await instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: childId, message: { message_id: childId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: steerText } }) }));
      expect(response.status).toBe(200);
      control.steerTarget = original;
    };
    await internal.drainInbox();
    if (evicted) {
      expect(cut).toBeDefined();
      state.storage.kv.put('telegram_owner_inbox_v1', cut![0]);
      state.storage.kv.put('telegram_final_outbox_v1', cut![1]);
    }
  });
  if (evicted) await evictDurableObject(stub);
  await runInDurableObject(stub, async (instance, state) => {
    const finals = () => state.storage.kv.get<FinalRecord[]>('telegram_final_outbox_v1') ?? [];
    await vi.waitFor(async () => {
      await instance.alarm();
      expect(finals().find(row => row.trace === `tg-${parentId}`)).toMatchObject({ status: 'delivered', settled: true });
    }, { timeout: 20_000, interval: 50 });
    const rows = await new TelegramOwnerInbox(state.storage, persistInboxWake).records();
    const child = rows.find(row => row.updateId === childId)!;
    // The run accepted the steer, a later round heard it, and the run's own final was delivered.
    expect(acceptedSteer).toBe(true);
    expect(modelInputs.slice(inputsBefore).some(input => JSON.stringify(input).includes('While you were working, the owner added:') && JSON.stringify(input).includes(steerText))).toBe(true);
    expect(rows.find(row => row.updateId === parentId)).toMatchObject({ state: 'completed', reason: 'delivery_ack' });
    expect(finals().filter(row => row.id.startsWith(`steer-failure:${child.id}:`)).map(row => row.payload.text), worldNote(state)).toEqual([]);
    expect(outbox.slice(sentBefore).filter(item => String(item.body.text).includes("I can't tell what I'd already done")).map(item => item.body.text)).toEqual([]);
    expect(child).toMatchObject({ state: 'completed', reason: 'target_final_committed', body: '' });
    expect(child.outcomeNoticeQueued).not.toBe(true);
    await state.storage.deleteAlarm();
  });
}, 30_000);

it.each([false, true])('accepted concurrent forget after the final model round has a consumed or visible child outcome (target stopped=%s)', async (stopped) => {
  const subject = 81101;
  const parentId = stopped ? 994421 : 994411;
  const childId = parentId + 1;
  let acceptedSteer: boolean | undefined;
  const marker = 'FORGET-CONCURRENT-SYNTHETIC';
  const { TelegramOwnerInbox } = await import('../src/channels/telegram-owner-inbox');
  const { persistInboxWake } = await import('../src/scheduler/alarm-slot');
  await runInDurableObject(doStub(subject), async (instance, state) => {
    const binding = { bot: 'hermetic-test-bot-token', subject: String(subject), doName: route(subject).doName };
    await state.storage.put({ telegram_subject: String(subject), do_name: route(subject).doName });
    const inbox = new TelegramOwnerInbox(state.storage, persistInboxWake);
    await inbox.admit(binding, parentId, JSON.stringify({ update_id: parentId, message: { message_id: parentId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: 'Synthetic first request with one final answer.' } }));
    onFixtureReply = async () => {
      const internal = instance as unknown as { activeInbox: { runId: string }; runtimes: { telegram: { control: import('../src/channels/turn-control').TurnControl } } };
      const control = internal.runtimes.telegram.control;
      if (stopped) expect(control.stopTarget(internal.activeInbox.runId)).toBe(true);
      const original = control.steerTarget.bind(control);
      control.steerTarget = (...args) => { acceptedSteer = original(...args); return acceptedSteer; };
      const response = await instance.fetch(new Request('https://telegram-owner/enqueue', { method: 'POST', headers: { 'x-waldo-inbox-secret': 'hermetic-test-webhook-secret', 'x-waldo-telegram-subject': String(subject), 'x-waldo-do-name': route(subject).doName }, body: JSON.stringify({ update_id: childId, message: { message_id: childId, from: { id: subject, is_bot: false }, chat: { id: subject, type: 'private' }, text: `Forget ${marker}.` } }) }));
      expect(response.status).toBe(200);
      control.steerTarget = original;
    };
    await (instance as unknown as { drainInbox(): Promise<void> }).drainInbox();
    await instance.alarm();
    // A fair alarm may service transport before the child inbox. Completion is
    // its consumed state or committed visible outcome, not a number of alarms.
    await vi.waitFor(async () => {
      await instance.alarm();
      const row = (await inbox.records()).find(row => row.updateId === childId)!;
      const finals = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? [];
      expect(row.state === 'consumed' || row.state === 'completed' || finals.some(final => final.trace === `tg-${childId}`)).toBe(true);
    }, { timeout: 8000, interval: 50 });
    const child = (await inbox.records()).find(row => row.updateId === childId)!;
    const finals = state.storage.kv.get<import('../src/channels/telegram-final-outbox').FinalRecord[]>('telegram_final_outbox_v1') ?? [];
    expect(acceptedSteer).toBe(!stopped);
    const consumed = child.state === 'consumed' || child.state === 'completed';
    const visibleOutcome = finals.some(row => row.trace === `tg-${childId}`);
    expect(consumed || visibleOutcome, JSON.stringify({ state: child.state, reason: child.reason, seenByModel: JSON.stringify(modelInputs).includes(marker), acceptedSteer, visibleOutcome, parentNotice: finals.some(row => row.trace === `tg-${parentId}`) })).toBe(true);
    await state.storage.deleteAlarm();
  });
});

it('late steering to a closed target becomes one ordinary FIFO turn with unchanged admission identity',async()=>{
 const subject=81102;await runInDurableObject(doStub(subject),async(instance,state)=>{
  const {TelegramOwnerInbox}=await import('../src/channels/telegram-owner-inbox');const {persistInboxWake}=await import('../src/scheduler/alarm-slot');
  const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
  await state.storage.put({telegram_subject:String(subject),do_name:binding.doName});
  const body=JSON.stringify({update_id:994501,message:{message_id:994501,from:{id:subject,is_bot:false},chat:{id:subject,type:'private'},text:'LATE_STEER_ORDINARY_FIXTURE'}});
  await inbox.admit(binding,994501,body,{kind:'steer',targetRun:'closed-target'});const before=(await inbox.records()).find(row=>row.updateId===994501)!;
  await (instance as unknown as {drainInbox():Promise<void>}).drainInbox();
  const after=(await inbox.records()).find(row=>row.id===before.id)!;expect(after.control).toBeUndefined();expect(after.digest).toBe(before.digest);expect(after.sequence).toBe(before.sequence);
  expect(modelInputs.some(input=>JSON.stringify(input).includes('LATE_STEER_ORDINARY_FIXTURE'))).toBe(true);
  const count=modelInputs.length;expect(await inbox.admit(binding,994501,body)).toBe('duplicate');await instance.alarm();expect(modelInputs).toHaveLength(count);await state.storage.deleteAlarm();
 });
});

it.each(['false','missing'])('durable child consumption %s halts before hearing or exposing steering text',async fault=>{
 const subject=fault==='false'?81101:81102;await runInDurableObject(doStub(subject),async(instance,state)=>{
  const {TelegramOwnerInbox}=await import('../src/channels/telegram-owner-inbox');const {persistInboxWake}=await import('../src/scheduler/alarm-slot');
  const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
  await state.storage.put({telegram_subject:String(subject),do_name:binding.doName});
  const internal=instance as unknown as {activeInbox:import('../src/channels/telegram-owner-inbox').InboxRecord;inbox:import('../src/channels/telegram-owner-inbox').TelegramOwnerInbox;turn:()=>Promise<void>;drainInbox:()=>Promise<void>;runtimes:{telegram:{control:import('../src/channels/turn-control').TurnControl}}};
  const originalTurn=internal.turn;const originalTransition=internal.inbox.transition.bind(internal.inbox);
  await inbox.admit(binding,994601,'{}');let used=false;
  internal.turn=async()=>{
   const target=internal.activeInbox.runId!;const control=internal.runtimes.telegram.control;control.begin(true);
   if(fault==='false'){await inbox.admit(binding,994602,'fictional steer',{kind:'steer',targetRun:target});await inbox.claim('hermetic-test-bot-token:telegram:994602','child','child-run',Date.now()+180000);}
   internal.inbox.transition=async(...args)=>args[2]==='consumed'?false:originalTransition(...args);
   expect(control.steerTarget(target,994602,{text:'NEVER_EXPOSED_STEER',foreignRanges:[]})).toBe(true);
   await expect(control.roundAsync()).rejects.toThrow();expect(control.heard()).toEqual([]);used=true;control.end();
  };
  await internal.drainInbox();expect(used).toBe(true);expect(JSON.stringify(modelInputs)).not.toContain('NEVER_EXPOSED_STEER');
  internal.turn=originalTurn;internal.inbox.transition=originalTransition;await state.storage.deleteAlarm();
 });
});

it('late consumed-child recovery preserves a durable notice wake through outbox failure and dedupes its outcome',async()=>{
 const subject=81102;await runInDurableObject(doStub(subject),async(instance,state)=>{
  const {TelegramOwnerInbox}=await import('../src/channels/telegram-owner-inbox');const {persistInboxWake}=await import('../src/scheduler/alarm-slot');
  const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
  await state.storage.put({telegram_subject:String(subject),do_name:binding.doName});
  await inbox.admit(binding,994701,'consumed fixture',{kind:'steer',targetRun:'old-parent'});const child=(await inbox.records()).find(row=>row.updateId===994701)!;
  await inbox.claim(child.id,'old-child-attempt','child-run',Date.now()-10*60000);await inbox.transition(child.id,'old-child-attempt','consumed');await inbox.recover(new Set());
  const internal=instance as unknown as {setup(channel: string):{finalOutbox:import('../src/channels/telegram-final-outbox').TelegramFinalOutbox};notifyUncertainRecovery():Promise<void>};
  const outbox=internal.setup('telegram').finalOutbox;const enqueue=outbox.enqueueFenced.bind(outbox);outbox.enqueueFenced=async()=>{throw new Error('fictional outbox capacity');};
  await expect(internal.notifyUncertainRecovery()).rejects.toThrow('outbox capacity');
  const retained=(await inbox.records()).find(row=>row.id===child.id)!;expect(retained.state).toBe('quarantined');expect(retained.outcomeNoticeQueued).not.toBe(true);
  expect(state.storage.kv.get<number>('telegram_owner_inbox_due_v1')).toBeGreaterThan(Date.now()-1000);
  outbox.enqueueFenced=enqueue;await internal.notifyUncertainRecovery();await internal.notifyUncertainRecovery();
  const notices=outbox.records().filter(row=>row.trace==='tg-994701');expect(notices).toHaveLength(1);expect(notices[0]!.expiresAt).toBeUndefined();
  expect((await inbox.records()).find(row=>row.id===child.id)).toMatchObject({state:'quarantined',body:'',outcomeNoticeQueued:true});
  expect(await inbox.claim(child.id,'retry','replacement-run',Date.now()+10000)).toBeNull();await state.storage.deleteAlarm();
 });
});


it('legacy erased never-consumed steering gets one truthful not-processed notice without replay or repeated wake',async()=>{
 const subject=81101;await runInDurableObject(doStub(subject),async(instance,state)=>{
  const {TelegramOwnerInbox}=await import('../src/channels/telegram-owner-inbox');const {persistInboxWake}=await import('../src/scheduler/alarm-slot');
  const inbox=new TelegramOwnerInbox(state.storage,persistInboxWake);const binding={bot:'hermetic-test-bot-token',subject:String(subject),doName:route(subject).doName};
  await state.storage.put({telegram_subject:String(subject),do_name:binding.doName});await inbox.admit(binding,994801,'old erased message',{kind:'steer',targetRun:'old-run'});
  const child=(await inbox.records()).find(row=>row.updateId===994801)!;await inbox.claim(child.id,'old-attempt','old-control',Date.now()-10*60000);await inbox.transition(child.id,'old-attempt','quarantined','not_consumed');
  const internal=instance as unknown as {notifyUncertainRecovery():Promise<void>;setup(channel: string):{finalOutbox:import('../src/channels/telegram-final-outbox').TelegramFinalOutbox}};
  await internal.notifyUncertainRecovery();await internal.notifyUncertainRecovery();const notices=internal.setup('telegram').finalOutbox.records().filter(row=>row.trace==='tg-994801');
  expect(notices).toHaveLength(1);expect(notices[0]!.payload.text).toContain('not processed');expect(notices[0]!.payload.text).not.toContain('was used');
  expect(await inbox.claim(child.id,'retry','replacement',Date.now()+10000)).toBeNull();expect((await inbox.records()).find(row=>row.id===child.id)?.outcomeNoticeQueued).toBe(true);await state.storage.deleteAlarm();
 });
});

it('real webhook/inbox/turn path emits each verified owner email in Worker logs and refreshes a cached runtime', async () => {
  const a = { owner_id: '10000000-0000-0000-0000-00000000000a', owner_email: 'trace-a@test.invalid' };
  const b = { owner_id: '10000000-0000-0000-0000-00000000000b', owner_email: 'trace-b@test.invalid' };
  traceIdentities.set(81103, a); traceIdentities.set(81104, b);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await Promise.all([send(81103, 'Synthetic hello', 994901), send(81104, 'Synthetic hello', 994902)]);
    traceIdentities.set(81103, { ...a, owner_email: 'trace-new@test.invalid' });
    await send(81103, 'Synthetic hello again', 994903);
    const rows = log.mock.calls.flatMap(([line]) => {
      try { return [JSON.parse(String(line))]; } catch { return []; }
    });
    for (const [id, identity] of [[994901, a], [994902, b], [994903, { ...a, owner_email: 'trace-new@test.invalid' }]] as const) {
      // Hop lines carry the verified owner; the model_served event names only the owner object.
      const hops = rows.filter(row => row.trace === `tg-${id}` && row.hop !== undefined);
      expect(hops.some(row => row.hop === 'run_end')).toBe(true);
      for (const hop of hops) expect(hop).toMatchObject({ ...identity, owner_identity: 'verified' });
      expect(JSON.stringify(hops)).not.toMatch(/hermetic-test-(bot-token|webhook-secret|model-key)|hermetic-google-secret/);
    }
  } finally {
    log.mockRestore();
    for (const subject of [81103, 81104]) await runInDurableObject(doStub(subject), async (_instance, state) => { await state.storage.deleteAlarm(); });
  }
});
