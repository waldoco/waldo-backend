import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { episodeIndex } from '../src/channels/episodes';
import { traceBook } from '../src/channels/harness';
import { reminderBook } from '../src/channels/reminders';
import { TelegramFinalOutbox } from '../src/channels/telegram-final-outbox';
import { canonicalOwnerConversationStore } from '../src/conversation/canonical-owner-store';
import { claimStore } from '../src/memory/claims';
import { persistTransportWake, TASK_JOBS_DUE_KEY } from '../src/scheduler/alarm-slot';
import { jobBook } from '../src/tasks/jobs';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { MAIL_ONLY_GOOGLE } from './helpers/google-grant';
// An owner's day is seeded on whatever zone is known, and a Brief, Check-in or Close due within the last hour runs at once, so
// these tests run at 10:00Z, clear of every slot's hour in the zones they use.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse('2026-12-08T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

const REMINDER_TEXT = 'Time to call Sam.';
const model = vi.hoisted(() => ({ calls: 0, requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    model.calls += 1;
    const sent = JSON.stringify(request);
    model.requests.push(sent);
    return { ok: true as const, data: { model: request.request.model, text: sent.includes('Reminder due now') ? 'Time to call Sam.' : 'Noted.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const ownerHex = OWNER_ID.replaceAll('-', '');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
// The row an older release armed for the retired event-brief sweep; it drains as a retired kind when due.
const OLD_BRIEF_SWEEP_ID = 'event-brief-sweep';

type Authority = 'current' | 'revoked' | 'outage';
const wire = { authority: 'current' as Authority, presence: 'current' as 'current' | 'revoked', asked: [] as string[], other: [] as string[], telegramSent: [] as { chat_id: number; text: string }[] };
beforeEach(() => {
  model.calls = 0; model.requests = []; wire.authority = 'current'; wire.presence = 'current'; wire.asked = []; wire.other = []; wire.telegramSent = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    if (fn === 'owner_runtime_authority') {
      wire.asked.push(fn);
      if (wire.authority === 'outage') throw new Error('directory unavailable');
      if (wire.authority === 'revoked') return Response.json(null);
      const asked = JSON.parse(String(init?.body)) as { p_do_name: string };
      return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    }
    // Every alarm reports one signed heartbeat to the directory for the Cron sweeper; it is not provider traffic.
    if (fn === 'owner_heartbeat') return Response.json(null);
    if (fn === 'assert_channel_presence') { wire.asked.push(fn); return Response.json(true); }
    if (fn === 'common_owner_authority') { wire.asked.push(fn); return wire.presence === 'revoked' ? Response.json(null) : presenceAuthority(OWNER_ID, init?.body); }
    if (fn === 'app_session_authority') {
      wire.asked.push(fn);
      const asked = JSON.parse(String(init?.body)) as { p_do_name: string; p_session_hash: string };
      return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    }
    if (fn === 'health_context_read') { wire.asked.push(fn); return Response.json(null); }
    if (fn === 'health_log_recent') return Response.json([]);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (/^https:\/\/api\.telegram\.org\/bot[^/]+\/sendMessage$/.test(url)) {
      const sent = JSON.parse(String(init?.body)) as { chat_id: number; text: string };
      wire.telegramSent.push({ chat_id: sent.chat_id, text: sent.text });
      return Response.json({ ok: true, result: { message_id: 40 + wire.telegramSent.length, chat: { id: sent.chat_id } } });
    }
    if (/\/rest\/v1\/rpc\/health_night_read$/.test(url)) return Response.json({ night: null });
    wire.other.push(url);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

type Identity = Readonly<{ telegram?: boolean; telegramUnlinked?: boolean; app?: 'own' | 'foreign' | 'none'; telegramReply?: string; alarms?: number; sweepDue?: boolean }>;
const driveAlarm = async (name: string, identity: Identity) => {
  const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name));
  return runInDurableObject(stub, async (_instance, state) => {
    claimStore(state.storage.sql);
    ensureSchema(state.storage);
    traceBook(state.storage.sql);
    const clockBack = (ms: number) => () => new Date(Date.now() - ms);
    const book = reminderBook(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), { timezone: 'UTC', now: clockBack(3_600_000) }, () => 'rem-1');
    const remindAt = clockBack(30 * 60_000)().toISOString().slice(0, 16);
    const reminder = await book.set({ note: 'call Sam', at: remindAt, repeat: 'none' });
    state.storage.kv.put('do_name', name);
    // The interval's phase sits on the due occurrence, so no later occurrence has come due yet whatever the wall clock reads.
    const sweepAt = Date.now() - 60_000;
    if (identity.sweepDue) await state.storage.put('google:accounts', MAIL_ONLY_GOOGLE);
    if (identity.sweepDue) await new Scheduler(state.storage.sql, state.storage, productionDeps()).schedule({ id: OLD_BRIEF_SWEEP_ID, kind: 'pre_activity_spot', payloadRefs: { id: OLD_BRIEF_SWEEP_ID }, occurrenceAt: sweepAt, dueAt: sweepAt, recurrence: { type: 'interval', every_ms: 10 * 60_000, phase_ms: sweepAt % (10 * 60_000) } });
    if (identity.telegram) state.storage.kv.put('telegram_subject', '7');
    if (identity.telegramUnlinked) state.storage.kv.put('telegram_unlinked', true);
    if (identity.app === 'own') state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    if (identity.app === 'foreign') state.storage.kv.put('app_subject', String(appSubjectFor('another-owner')));
    // A reply to an earlier Telegram turn, still waiting in the transport outbox.
    if (identity.telegramReply) await new TelegramFinalOutbox(state.storage.kv, () => Date.now() - 60_000, (rows, due) => persistTransportWake(state.storage, rows, due))
      .enqueue({ id: 'turn:telegram-1', trace: 'tg-1', payload: { chat_id: 7, text: identity.telegramReply }, ownerSubject: '7', doName: name, bot: '7' });
    const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
    try {
      // Each direct call stands in for the platform's invocation, which consumes the alarm that fired: a pass leaves the
      // alarm state it found, so the wake read afterwards is only the one the pass asked for.
      for (let pass = 0; pass < (identity.alarms ?? 1); pass++) { await state.storage.deleteAlarm(); await owner.alarm(); }
      const askedByAlarm = [...wire.asked];
      const wake = await state.storage.getAlarm();
      const principal = `prn_${ownerHex}`, tenant = `ten_${ownerHex}`;
      const history = canonicalOwnerConversationStore(state.storage, { invocation: { verified_authority: { principal_ref: principal, tenant_ref: tenant } }, assertCurrent: async () => undefined } as never);
      // The app's own read, through its real chat route and session check.
      const chat = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main', { headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64) } }));
      const read = chat.status === 200 ? (await chat.json() as { messages: { role: string; text: string; channel: string }[] }).messages.map(({ role, text, channel }) => ({ role, text, channel })) : chat.status;
      return {
        remindAt,
        askedByAlarm,
        retriesAt: wake === null ? null : wake - Date.now(),
        chat: read,
        transcript: (await history.load()).entries.map(entry => ({ role: entry.role, surface: entry.surface, text: entry.appPayload })),
        due: state.storage.sql.exec<{ status: string; attempts: number }>("SELECT status, attempts FROM schedule WHERE id = ?", reminder.id).toArray(),
        queuedOnTelegram: ((await state.storage.get<{ payload: { chat_id: number } }[]>('telegram_final_outbox_v1')) ?? []).map(row => row.payload.chat_id),
        held: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_log WHERE hop = 'scheduled_admission'").one().n,
        sweep: state.storage.sql.exec<{ status: string }>("SELECT status FROM schedule WHERE id = ?", OLD_BRIEF_SWEEP_ID).toArray().map(row => row.status),
        sweepRuns: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = ?", OLD_BRIEF_SWEEP_ID).one().n,
        dropped: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM trace_log WHERE hop IN ('scheduled_drop', 'scheduled_hold')").one().n,
        outcomes: state.storage.sql.exec<{ outcome: string }>("SELECT outcome FROM schedule_runs WHERE schedule_id = ?", reminder.id).toArray().map(row => row.outcome),
        episodes: episodeIndex(state.storage.sql).since(0, 100_000).map(({ speaker, text }) => ({ speaker, text })),
        kept: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'wake_unreached'").one().n
          ? state.storage.sql.exec<{ line: string }>('SELECT line FROM wake_unreached ORDER BY seq').toArray().map(row => row.line) : [],
      };
    } finally { await state.storage.deleteAlarm(); }
  });
};

describe('scheduled work for an owner with no Telegram link', () => {
  it('delivers a due reminder into the app transcript, with no Telegram traffic', async () => {
    const outcome = await driveAlarm('app-only-reminder', { app: 'own' });
    expect(outcome.chat).toEqual([{ role: 'assistant', text: REMINDER_TEXT, channel: 'app' }]);
    expect(outcome.transcript).toEqual([{ role: 'assistant', surface: 'app', text: REMINDER_TEXT }]);
    expect(outcome.due).toEqual([]);
    expect(outcome.outcomes).toEqual(['ok']);
    expect(model.calls).toBe(1);
    expect(wire.other).toEqual([]);
  });

  it('does the same for an owner who unlinked Telegram and uses the app', async () => {
    const outcome = await driveAlarm('app-after-unlink', { telegram: true, telegramUnlinked: true, app: 'own' });
    expect(outcome.transcript).toEqual([{ role: 'assistant', surface: 'app', text: REMINDER_TEXT }]);
    expect(outcome.outcomes).toEqual(['ok']);
  });

  it.each([['revoked', false], ['outage', true]] as const)('runs nothing when the directory says %s, keeps the reminder, and only an outage asks again', async (authority, asksAgain) => {
    wire.authority = authority;
    const outcome = await driveAlarm(`app-authority-${authority}`, { app: 'own' });
    expect(outcome).toMatchObject({ transcript: [], queuedOnTelegram: [], due: [{ status: 'armed', attempts: 0 }], outcomes: [] });
    expect(model.calls).toBe(0);
    expect(wire.other).toEqual([]);
    if (asksAgain) expect(outcome.retriesAt).toBeGreaterThan(30_000);
    else expect(outcome.retriesAt).toBeNull();
  });

  // A worker's attempt keeps calling the owner object; the lane that starts and restarts attempts does not run for an owner
  // the directory no longer admits. Its due wake is set for a later look rather than left due, which re-armed the alarm every
  // 30 seconds, and a running attempt goes back to the queue so it resumes once the owner is admitted again.
  it.each([['revoked', 'app', 15 * 60_000, 'queued'], ['outage', 'app', 60_000, 'running'], ['revoked', 'telegram', 15 * 60_000, 'queued']] as const)('holds the jobs lane when the directory says %s (%s owner)', async (authority, surface, recheck, status) => {
    if (surface === 'app') wire.authority = authority; else wire.presence = 'revoked';
    const name = `${surface}-jobs-${authority}`;
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      state.storage.kv.put('do_name', name);
      if (surface === 'app') state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      else state.storage.kv.put('telegram_subject', '7');
      const book = jobBook(state.storage.sql, { now: Date.now, newId: () => '0123456789ab', newToken: () => 'tok' });
      const { job } = book.create({ kind: 'task', profile: 'reader', idempotencyKey: 'k', origin: 'app-1', surface: 'app', dueAt: Date.now(), deadlineAt: Date.now() + 3_600_000,
        brief: { title: 'Inbox', goal: 'Read it.', context: '', done_when: 'A list.', effort: 'standard', timezone: 'UTC', started_at: Date.now() } });
      expect(book.startAttempt(job.id)).not.toBeNull();
      await state.storage.put(TASK_JOBS_DUE_KEY, Date.now() - 1_000);
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      try {
        const before = Date.now();
        await state.storage.deleteAlarm();
        await owner.alarm();
        const due = await state.storage.get<number>(TASK_JOBS_DUE_KEY);
        expect(due).toBeGreaterThanOrEqual(before + recheck);
        expect(due).toBeLessThanOrEqual(Date.now() + recheck);
        expect((await state.storage.getAlarm())! - Date.now()).toBeGreaterThan(30_000);
        expect(book.get(job.id)).toMatchObject({ status, crashes: 0 });
      } finally { await state.storage.deleteAlarm(); }
    });
  });

  // With no surface at all, the account the directory keeps active still runs: the reminder the owner set is kept, marked as
  // theirs with when it came due, for the first run once a surface reaches them.
  it.each([['none'], ['foreign']] as const)('runs the work of an active account no surface reaches and keeps what it would say (%s app binding)', async app => {
    const outcome = await driveAlarm(`app-unbound-${app}`, { app });
    expect(outcome.askedByAlarm).toContain('owner_runtime_authority');
    expect(outcome).toMatchObject({ transcript: [], queuedOnTelegram: [], due: [], outcomes: ['ok'] });
    expect(outcome.kept).toEqual([`Came due ${outcome.remindAt} (UTC), a reminder the owner asked for:\n${REMINDER_TEXT}`]);
    expect(wire.other).toEqual([]);
  });

  it.each([['revoked', false], ['outage', true]] as const)('runs nothing for an owner no surface reaches when the directory says %s, and only an outage asks again', async (authority, asksAgain) => {
    wire.authority = authority;
    const outcome = await driveAlarm(`app-unbound-${authority}`, { app: 'none' });
    expect(outcome).toMatchObject({ transcript: [], queuedOnTelegram: [], due: [{ status: 'armed', attempts: 0 }], outcomes: [] });
    expect(model.calls).toBe(0);
    if (asksAgain) expect(outcome.retriesAt).toBeGreaterThan(30_000);
    else expect(outcome.retriesAt).toBeNull();
  });

});

describe('scheduled reminders for a Telegram-linked owner', () => {
  it('delivers a due reminder in the app once the owner has used the app, queues nothing on Telegram, and sends Telegram one plain copy', async () => {
    const outcome = await driveAlarm('telegram-linked-with-app', { telegram: true, app: 'own' });
    expect(outcome.askedByAlarm).toContain('owner_runtime_authority');
    expect(outcome.transcript).toEqual([{ role: 'assistant', surface: 'app', text: REMINDER_TEXT }]);
    expect(outcome.queuedOnTelegram).toEqual([]);
    expect(wire.telegramSent).toEqual([{ chat_id: 7, text: REMINDER_TEXT }]);
    expect(outcome.due).toEqual([]);
    expect(outcome.outcomes).toEqual(['ok']);
  });

  it('still delivers a queued Telegram turn reply on Telegram while the reminder goes to the app with one plain copy', async () => {
    const outcome = await driveAlarm('telegram-linked-reply-and-reminder', { telegram: true, app: 'own', telegramReply: 'Here is your answer.', alarms: 2 });
    expect(wire.telegramSent).toEqual([{ chat_id: 7, text: 'Here is your answer.' }, { chat_id: 7, text: REMINDER_TEXT }]);
    expect(outcome.transcript).toEqual([{ role: 'assistant', surface: 'app', text: REMINDER_TEXT }]);
    expect(outcome.outcomes).toEqual(['ok']);
  });

  it('deletes an event-brief sweep row an older release left, for an owner who also uses the app, with no hold for a time zone the app has not confirmed', async () => {
    const outcome = await driveAlarm('telegram-linked-app-sweep', { telegram: true, app: 'own', sweepDue: true });
    expect(outcome).toMatchObject({ sweep: [], sweepRuns: 1, dropped: 0 });
  });

  it.each([['none'], ['foreign']] as const)('keeps the reminder on Telegram while the owner has no app binding of their own (%s)', async app => {
    const outcome = await driveAlarm(`telegram-linked-app-${app}`, { telegram: true, app });
    expect(outcome.askedByAlarm).not.toContain('owner_runtime_authority');
    expect(outcome.askedByAlarm).toContain('common_owner_authority');
    expect(outcome.transcript).toEqual([]);
    expect(outcome.queuedOnTelegram).toEqual([7]);
  });

  it.each([['revoked', false], ['outage', true]] as const)('holds the whole scheduled pass when the directory says %s: no reminder anywhere, the old event-brief sweep row untouched, and only an outage asks again', async (authority, asksAgain) => {
    wire.authority = authority;
    const outcome = await driveAlarm(`telegram-linked-authority-${authority}`, { telegram: true, app: 'own', sweepDue: true });
    expect(outcome).toMatchObject({ transcript: [], queuedOnTelegram: [], due: [{ status: 'armed', attempts: 0 }], outcomes: [], sweep: ['armed'], sweepRuns: 0 });
    expect(wire.telegramSent).toEqual([]);
    expect(outcome.held).toBe(1);
    // The Telegram runtime still plans the day's cards when it boots; no reminder is written.
    expect(model.requests.filter(sent => sent.includes('Reminder due now'))).toEqual([]);
    if (asksAgain) expect(outcome.retriesAt).toBeGreaterThan(30_000);
    else expect(outcome.retriesAt).toBeNull();
  });
});

describe('the episode index after a scheduled app message', () => {
  it.each([['app-only', { app: 'own' }, []], ['telegram-copy', { telegram: true, app: 'own' }, [{ chat_id: 7, text: REMINDER_TEXT }]]] as const)('holds the reply once, as Waldo, next to its machine prompt (%s)', async (label, identity, copies) => {
    const outcome = await driveAlarm(`scheduled-episodes-${label}`, identity);
    expect(outcome.transcript).toEqual([{ role: 'assistant', surface: 'app', text: REMINDER_TEXT }]);
    expect(outcome.episodes.filter(episode => episode.text === REMINDER_TEXT)).toEqual([{ speaker: 'waldo', text: REMINDER_TEXT }]);
    expect(outcome.episodes.map(episode => episode.speaker).sort()).toEqual(['system', 'waldo']);
    expect(wire.telegramSent).toEqual(copies);
  });
});

describe('the owner\'s next app turn after a scheduled message', () => {
  it('sees the reminder in its history and continues the same transcript', async () => {
    const name = 'app-turn-alarm-turn';
    const headers = { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'a'.repeat(64), 'content-type': 'application/json' };
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      const turn = async (clientId: string, text: string) => {
        const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers, body: JSON.stringify({ client_message_id: clientId, text }) }));
        expect(sent.status).toBe(202);
        const { message_id: id } = await sent.json() as { message_id: string };
        await vi.waitFor(() => expect(state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
        return id;
      };
      try {
        const first = await turn('client-turn-0001', 'Hello there.');
        const clockBack = (ms: number) => () => new Date(Date.now() - ms);
        await reminderBook(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), { timezone: 'UTC', now: clockBack(3_600_000) }, () => 'rem-turn')
          .set({ note: 'call Sam', at: clockBack(30 * 60_000)().toISOString().slice(0, 16), repeat: 'none' });
        await owner.alarm();
        const second = await turn('client-turn-0002', 'What was that reminder?');
        const page = await (await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main', { headers }))).json() as { messages: { id: string; role: string; text: string; parent_id: string | null }[] };
        const oldestFirst = [...page.messages].reverse();
        expect(oldestFirst.map(row => [row.role, row.text])).toEqual([['user', 'Hello there.'], ['assistant', 'Noted.'], ['assistant', REMINDER_TEXT], ['user', 'What was that reminder?'], ['assistant', 'Noted.']]);
        expect(oldestFirst[2]!.parent_id).toBe(oldestFirst[1]!.id);
        expect(oldestFirst[3]!.id).toBe(second);
        expect(oldestFirst[3]!.parent_id).toBe(oldestFirst[2]!.id);
        expect(oldestFirst[0]!.id).toBe(first);
        expect(model.requests.at(-1)).toContain(REMINDER_TEXT);
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
