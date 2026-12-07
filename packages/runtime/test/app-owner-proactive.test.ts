import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { NIGHTLY_ID } from '../src/channels/episodes';
import { traceBook } from '../src/channels/harness';
import { localIso } from '../src/channels/reminders';
import { DAY_CARDS } from '../src/prompt/day-cards';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { readOwnerDemand } from '../src/health/calendar-demand-route';
import { shiftDay } from '../src/health/scores/time';
import { ensureSchema } from '../src/tracer/schema';
import { TASK_JOBS_DUE_KEY } from '../src/scheduler/alarm-slot';
import { jobBook } from '../src/tasks/jobs';
import { MAIL_ONLY_GOOGLE } from './helpers/google-grant';
import { sends } from './helpers/run-end';

const CARD_TEXT = 'Your morning is clear until noon.';
const model = vi.hoisted(() => ({ calls: 0, requests: [] as string[], reply: '', end: null as null | string, call: null as null | Readonly<{ name: string; arguments: string }> }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    model.calls += 1;
    model.requests.push(JSON.stringify(request.request));
    // A loop run ends with the scripted end_run call.
    // A loop run may make one scripted call first, then end.
    const first = model.call !== null && JSON.stringify(request.request).includes('This run:') ? model.call : null;
    if (first) { model.call = null; return { ok: true as const, data: { model: request.request.model, text: '', tool_calls: [{ call_id: 'scripted', ...first }], input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } }; }
    const ends = model.end !== null && JSON.stringify(request.request).includes('This run:') && request.request.tools?.some(tool => tool.name === 'end_run');
    return { ok: true as const, data: { model: request.request.model, text: ends ? '' : model.reply || CARD_TEXT, ...(ends ? { tool_calls: [{ call_id: 'end', name: 'end_run', arguments: model.end! }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '4a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
// A fallback zone that differs from the directory's 'UTC' default, so saving the fallback is observable.
const FALLBACK = 'Asia/Tokyo';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const wire = { saved: [] as string[], telegramSent: 0, other: [] as string[], healthLogs: [] as unknown[] };

beforeEach(() => {
  model.calls = 0; model.requests = []; model.reply = ''; model.end = null; model.call = null; wire.saved = []; wire.telegramSent = 0; wire.other = []; wire.healthLogs = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'set_owner_settings') { wire.saved.push(asked.p_timezone!); return Response.json(true); }
    if (fn === 'health_log_recent') return Response.json(wire.healthLogs);
    if (fn === 'health_context_read' || fn === 'assert_channel_presence') return Response.json(fn === 'assert_channel_presence' ? true : null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (url.startsWith('https://api.telegram.org/')) { wire.telegramSent += 1; return Response.json({ ok: true, result: { message_id: 1, chat: { id: 7 } } }); }
    wire.other.push(url);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

type Runtime = Readonly<{ ready: Promise<unknown>; timezone: string; view(session: { token: string; csrf: string; expires: number }, notice: null): Promise<{ timezoneConfirmed: boolean }>; act(action: { action: string; id?: string; value?: string }): Promise<boolean | string> }>;
type Owner = Readonly<{ setup(channel: string): Runtime; fetch(request: Request): Promise<Response>; alarm(): Promise<void> }>;
type Stored = Readonly<{ zone?: string; confirmed?: boolean; capture?: boolean }>;

const withAppOwner = async <T>(name: string, stored: Stored, run: (owner: Owner, state: DurableObjectState) => Promise<T>): Promise<T> => {
  const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name));
  return runInDurableObject(stub, async (instance, state) => {
    // The pool's own OwnerDO has no runtime config; a real alarm it caught would throw and leave a pass hold in this storage.
    const poolAlarm = vi.spyOn(instance as InstanceType<typeof OwnerDO>, 'alarm').mockResolvedValue(undefined);
    claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
    state.storage.kv.put('do_name', name);
    state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    if (stored.zone) state.storage.kv.put('timezone', stored.zone);
    if (stored.confirmed) state.storage.kv.put('timezone_confirmed', true);
    await state.storage.put('google:accounts', MAIL_ONLY_GOOGLE);
    const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: FALLBACK, WALDO_OWNER_TELEGRAM_ID: undefined, ...(stored.capture ? { LANGFUSE_CAPTURE_TEXT: 'true', WALDO_ENVIRONMENT: 'staging' } : {}) }) as unknown as Owner;
    try { return await run(owner, state); } finally { await state.storage.deleteAlarm(); poolAlarm.mockRestore(); }
  });
};

type Row = Readonly<{ id: string; status: string; due_at: number; recurrence: string | null }>;
const schedule = (state: DurableObjectState) => Object.fromEntries(state.storage.sql
  .exec<Row>('SELECT id, status, due_at, recurrence_json AS recurrence FROM schedule').toArray().map(row => [row.id, row]));
// The row id the retired event-brief sweep used: nothing arms it now, and a row an older release left drains when due.
const OLD_BRIEF_SWEEP_ID = 'event-brief-sweep';
const OWN_JOBS = [NIGHTLY_ID, OLD_BRIEF_SWEEP_ID, ...DAY_CARDS.map(card => card.id)];
const ownJobs = (state: DurableObjectState) => Object.keys(schedule(state)).filter(id => OWN_JOBS.includes(id)).sort();
// The retired day cards' rows: nothing arms them now.
const cardRows = (state: DurableObjectState) => DAY_CARDS.map(card => card.id).filter(id => id in schedule(state));
const appChat = async (owner: Owner, name: string) => {
  const response = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main', { headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64) } }));
  expect(response.status).toBe(200);
  return (await response.json() as { messages: { role: string; text: string }[] }).messages.map(({ role, text }) => ({ role, text }));
};

describe('proactive work for an owner who only uses the app', () => {
  it('arms the overnight pass on first app use on the best-known zone while no zone is confirmed, the stored one when ingress brought it', async () => {
    for (const [name, stored] of [['proactive-unconfirmed', {}], ['proactive-ingress-zone', { zone: 'Europe/London' }]] as const) {
      await withAppOwner(name, stored, async (owner, state) => {
        await owner.setup('app').ready;
        expect(ownJobs(state)).toEqual([NIGHTLY_ID]);
        expect(JSON.parse(schedule(state)[NIGHTLY_ID]!.recurrence!)).toMatchObject({ type: 'daily_local', ...('zone' in stored ? { timezone: stored.zone } : {}) });
      });
    }
    expect(model.calls).toBe(0);
  });

  it('arms nightly in a confirmed zone on first app use, and no event-brief sweep or day card', async () => {
    await withAppOwner('proactive-confirmed-boot', { zone: 'Europe/London', confirmed: true }, async (owner, state) => {
      await owner.setup('app').ready;
      const rows = schedule(state);
      expect(JSON.parse(rows[NIGHTLY_ID]!.recurrence!)).toMatchObject({ type: 'daily_local', timezone: 'Europe/London' });
      expect(rows[OLD_BRIEF_SWEEP_ID]).toBeUndefined();
      expect(cardRows(state)).toEqual([]);
    });
    expect(model.calls).toBe(0);
  });

  it('the owner\'s first time-zone choice confirms it and arms the jobs in that zone, and the runtime uses the new zone', async () => {
    await withAppOwner('proactive-first-choice', {}, async (owner, state) => {
      await owner.setup('app').ready;
      expect((await owner.setup('app').view({ token: 't', csrf: 't', expires: Date.now() + 60_000 }, null)).timezoneConfirmed).toBe(false);
      expect(await owner.setup('app').act({ action: 'timezone.set', value: 'Asia/Kolkata' })).toBe(true);
      expect(wire.saved).toEqual(['Asia/Kolkata']);
      expect(state.storage.kv.get('timezone_confirmed')).toBe(true);
      expect((await owner.setup('app').view({ token: 't', csrf: 't', expires: Date.now() + 60_000 }, null)).timezoneConfirmed).toBe(true);
      const rows = schedule(state);
      expect(JSON.parse(rows[NIGHTLY_ID]!.recurrence!)).toMatchObject({ timezone: 'Asia/Kolkata' });
      expect(rows[OLD_BRIEF_SWEEP_ID]).toBeUndefined();
      expect(cardRows(state)).toEqual([]);
      expect(owner.setup('app').timezone).toBe('Asia/Kolkata');
    });
  });

  it('saving quiet hours never writes the time-zone fallback to the directory', async () => {
    await withAppOwner('proactive-quiet-unconfirmed', {}, async owner => {
      expect(await owner.setup('app').act({ action: 'proactivity.set', value: '22:00|07:00|normal' })).toBe(true);
    });
    await withAppOwner('proactive-quiet-confirmed', { zone: 'Europe/London', confirmed: true }, async owner => {
      expect(await owner.setup('app').act({ action: 'proactivity.set', value: '22:00|07:00|normal' })).toBe(true);
    });
    expect(wire.saved).toEqual(['UTC', 'Europe/London']);
  });

  it.each([false, true])('while no zone is confirmed, an event-brief sweep row an older release left on the app is deleted the first time the alarm meets it, with no hold (text capture %s)', async capture => {
    // The owner's day is seeded on the known zone and a slot due within the last hour runs at once: 10:00Z is clear of all three.
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse('2026-12-08T10:00:00Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    await withAppOwner(`proactive-brief-drop-${capture}`, { zone: 'UTC', capture }, async (owner, state) => {
      const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
      await scheduler.schedule({ id: OLD_BRIEF_SWEEP_ID, kind: 'pre_activity_spot', payloadRefs: { id: OLD_BRIEF_SWEEP_ID }, occurrenceAt: Date.now() - 60_000, dueAt: Date.now() - 60_000, recurrence: { type: 'interval', every_ms: 10 * 60_000, phase_ms: 0 } });
      await owner.alarm(); await owner.alarm();
      expect(model.calls).toBe(0);
      expect(schedule(state)[OLD_BRIEF_SWEEP_ID]).toBeUndefined();
      expect(state.storage.sql.exec<{ hop: string; note: string }>("SELECT hop, note FROM trace_log WHERE hop IN ('scheduled_drop', 'scheduled_hold')").toArray()).toEqual([]);
    });
    expect(wire.telegramSent).toBe(0);
  });

  it('a background task\'s report reaches the app chat once, as the admitted owner, and nothing goes to Telegram', async () => {
    const name = 'proactive-task-report';
    await withAppOwner(name, { zone: 'UTC', confirmed: true }, async (owner, state) => {
      const book = jobBook(state.storage.sql, { now: Date.now, newId: () => 'a1b2c3d4e5f6', newToken: () => 'tok-app' });
      const brief = { title: 'Inbox since Monday', goal: 'Find client mail that waits on a reply.', context: 'Clients write from company domains.', done_when: 'A list.', effort: 'standard' as const, timezone: 'UTC', started_at: Date.now() };
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'app-turn:call-1', origin: 'app-turn', surface: 'app', brief, dueAt: Date.now(), deadlineAt: Date.now() + 3_600_000 });
      const ticket = book.startAttempt(job.id)!;
      expect(book.report(ticket, { status: 'done', summary: 'Two client threads wait on you.', findings: [{ text: 'Asha asked for the quote.' }], proposals: [], left: [] }, { rounds: 2, costUsd: 0.01 })).toBe('accepted');
      await state.storage.put(TASK_JOBS_DUE_KEY, Date.now());
      await owner.alarm(); await owner.alarm(); await owner.alarm();
      expect(book.get(job.id)!.status).toBe('applied');
      // The queued record comes due a moment later; the next passes deliver it through the app route.
      await new Promise(resolve => setTimeout(resolve, 300));
      await owner.alarm(); await owner.alarm();
      expect((await appChat(owner, name)).filter(message => message.role === 'assistant' && message.text === CARD_TEXT)).toHaveLength(1);
      expect(model.requests.some(request => request.includes('A background task you started has finished') && request.includes('Asha asked for the quote.'))).toBe(true);
    });
    expect(wire.telegramSent).toBe(0);
  });

  // Every stored copy in the owner DO: KV values and the rows of every table it can read.
  const storedText = (state: DurableObjectState) => {
    const kv = [...state.storage.kv.list()].map(([key, value]) => `${key} ${JSON.stringify(value)}`);
    const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray().map(row => row.name);
    return [...kv, ...tables.flatMap(table => state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray().map(row => JSON.stringify(row)))].join('\n');
  };

  // A run Waldo starts is a machine turn. It is shown the one catalogue, raise_approval with it, but undoing the owner's card is
  // the owner's word: the call is refused at dispatch, not hidden.
  it('a loop run is a machine turn: its undo of an owner card is refused', async () => {
    await withAppOwner('proactive-no-raise', { zone: 'UTC', confirmed: true }, async (owner, state) => {
      await owner.setup('app').ready;
      await loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now)
        .arm({ id: 'follow_up:raise:0', kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Check in on the owner\'s day.', set_by: 'model' });
      model.requests = [];
      model.call = { name: 'raise_approval', arguments: JSON.stringify({ operation: 'undo', approval_id: 'pfixture-1' }) };
      await owner.alarm();
      expect(model.call).toBeNull();
      const after = model.requests.find(request => request.includes('"call_id":"scripted"') && request.includes('raise_approval') && request.includes('"output"'));
      expect(after).toBeDefined();
      expect(after).toContain('was not started by one of theirs');
    });
  });

  it('a loop run is written with the owner\'s health logs, but no stored copy of its prompt carries their numbers', async () => {
    const name = 'proactive-health-strip';
    const at = new Date(Date.now() - 3_600_000).toISOString();
    wire.healthLogs = [
      { id: 1, kind: 'meal', logged_at: at, payload: { description: 'oat bowl', calories_estimate: 640 } },
      { id: 2, kind: 'workout', logged_at: at, payload: { type: 'run', duration_minutes: 37 } },
    ];
    await withAppOwner(name, { zone: 'UTC', confirmed: true }, async (owner, state) => {
      await owner.setup('app').ready;
      await loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now)
        .arm({ id: 'follow_up:health:0', kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Check in on the owner\'s day.', set_by: 'model' });
      model.requests = [];
      model.end = JSON.stringify(sends(CARD_TEXT));
      await owner.alarm();
      // The spoken run is queued for delivery a moment later; the next passes deliver it through the app route.
      await new Promise(resolve => setTimeout(resolve, 300));
      await owner.alarm(); await owner.alarm();
      expect(await appChat(owner, name)).toContainEqual({ role: 'assistant', text: CARD_TEXT });
      const run = model.requests.find(request => request.includes('oat bowl'));
      expect(run).toContain('~640 kcal, estimate');
      expect(run).toContain('run, 37 min');
      const stored = storedText(state);
      expect(stored).toContain(CARD_TEXT);
      expect(stored).not.toContain('640 kcal');
      expect(stored).not.toContain('37 min');
    });
  });
});

describe('Weight\'s calendar demand route on the owner object', () => {
  it('answers only the Worker\'s signed request for this owner, reads no calendar without Google, and arms an unconfirmed owner\'s overnight pass on the best-known zone', async () => {
    await withAppOwner('demand-unconfirmed', {}, async (owner, state) => {
      const owners = { idFromName: (name: string) => name as never, get: () => ({ fetch: (request: Request) => owner.fetch(request) }) };
      const today = localIso(Date.now(), 'Europe/London').slice(0, 10);
      const range = { from: shiftDay(today, -2), to: today, timezone: 'Europe/London' };
      expect(await readOwnerDemand(owners, directory.WALDO_ROUTER_HMAC_SECRET, 'demand-unconfirmed', range)).toEqual({ state: 'unavailable', reason: 'not_connected' });
      // One content-free reason code per read.
      expect(state.storage.sql.exec("SELECT ok, note FROM trace_log WHERE hop = 'calendar_demand'").toArray()).toEqual([{ ok: 0, note: 'not_connected' }]);
      await owner.setup('app').ready;
      expect(ownJobs(state)).toEqual([NIGHTLY_ID]);
      await expect(readOwnerDemand(owners, 'forged-router-secret', 'demand-unconfirmed', range)).rejects.toThrow('calendar demand unavailable');
      await expect(readOwnerDemand(owners, directory.WALDO_ROUTER_HMAC_SECRET, 'someone-else', range)).rejects.toThrow('calendar demand unavailable');
    });
    expect(model.calls).toBe(0);
    expect(wire.telegramSent).toBe(0);
  });

  it('leaves a confirmed owner\'s armed jobs exactly as they were when a demand request boots the runtime again', async () => {
    const name = 'demand-confirmed', today = localIso(Date.now(), 'Europe/London').slice(0, 10);
    const range = { from: shiftDay(today, -2), to: today, timezone: 'Europe/London' };
    const changed: unknown[] = [];
    // Each pass is a fresh owner object on the same storage, as after an eviction, so the request boots the runtime again.
    for (let pass = 0; pass < 3; pass += 1) {
      await withAppOwner(name, { zone: 'Europe/London', confirmed: true }, async (owner, state) => {
        const rows = () => state.storage.sql.exec('SELECT * FROM schedule ORDER BY id').toArray();
        // A job part-way through its life, which has fired and failed twice: a boot must not hand it a fresh start.
        if (pass > 0) state.storage.sql.exec('UPDATE schedule SET attempts = 2, last_fired_at = due_at - 60000 WHERE id = ?', NIGHTLY_ID);
        const before = rows();
        const owners = { idFromName: (n: string) => n as never, get: () => ({ fetch: (request: Request) => owner.fetch(request) }) };
        expect(await readOwnerDemand(owners, directory.WALDO_ROUTER_HMAC_SECRET, name, range)).toEqual({ state: 'unavailable', reason: 'not_connected' });
        expect(ownJobs(state)).toEqual(expect.arrayContaining([NIGHTLY_ID]));
        expect(ownJobs(state)).not.toContain(OLD_BRIEF_SWEEP_ID);
        if (pass > 0) changed.push(rows().filter((row, i) => JSON.stringify(row) !== JSON.stringify(before[i])).map(row => row.id));
      });
    }
    expect(changed).toEqual([[], []]);
    expect(model.calls).toBe(0);
    expect(wire.telegramSent).toBe(0);
  });

  it('refuses a signed request on an object that has not been bound to that owner', async () => {
    const name = 'demand-unbound';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: FALLBACK, WALDO_OWNER_TELEGRAM_ID: undefined }) as unknown as Owner;
      const owners = { idFromName: (n: string) => n as never, get: () => ({ fetch: (request: Request) => owner.fetch(request) }) };
      const today = localIso(Date.now(), 'Europe/London').slice(0, 10);
      await expect(readOwnerDemand(owners, directory.WALDO_ROUTER_HMAC_SECRET, name, { from: shiftDay(today, -2), to: today, timezone: 'Europe/London' })).rejects.toThrow('calendar demand unavailable');
      expect(state.storage.kv.get('do_name')).toBeUndefined();
    });
  });
});
