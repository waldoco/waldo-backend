import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { Scheduler } from '../src/scheduler/multiplexer';
import { NIGHTLY_ID } from '../src/channels/episodes';
import { MEMORY_DAYTIME_ID, RETIRED_MACHINE_JOB, retiredScheduleKind } from '../src/scheduler/retired-kinds';
import type { Deps } from '../src/seams/deps';
import { jobBook } from '../src/tasks/jobs';
import { enqueueMachine } from '../src/tasks/machine';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { FINAL_OUTBOX_DUE_KEY, FINAL_OUTBOX_KEY, type FinalRecord } from '../src/channels/telegram-final-outbox';
import { appSubjectFor } from '../src/channels/app-api';
import type { TestStorageDO } from './support/worker-entry';
import { skipBaselines } from './helpers/baseline-clock';

const { OwnerDO } = await import('../src/channels/owner-do');

const HALF_HOUR = 30 * 60_000;
const NOW = Date.UTC(2026, 10, 30, 9);
let seq = 0;
const storage = () => env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`retired-kinds-${(seq += 1)}`)) as DurableObjectStub<TestStorageDO>;
const deps = (now: number): Deps => ({ now: () => now, newRunId: () => `run-${(seq += 1)}`, newOutboxId: () => 'out-fixed', sha256Hex: async () => 'sha-fixed' });
type Line = Parameters<Parameters<typeof retiredScheduleKind>[0]['log']>[0];

describe('a row of a retired schedule kind', () => {
  it('a recurring heartbeat row that comes due is deleted, not advanced to its next occurrence, and says so once', async () => runInDurableObject(storage(), async (_instance, state) => {
    const scheduler = new Scheduler(state.storage.sql, state.storage, deps(NOW));
    await scheduler.schedule({ id: 'heartbeat-tick', kind: 'heartbeat', payloadRefs: { id: 'heartbeat-tick' }, occurrenceAt: NOW - 1, dueAt: NOW - 1, recurrence: { type: 'interval', every_ms: HALF_HOUR, phase_ms: 0 } });
    const lines: Line[] = [];
    let dropped = 0;
    await scheduler.dispatchDue({ heartbeat: retiredScheduleKind({ cancel: id => scheduler.cancel(id), log: line => lines.push(line), alsoDrop: () => { dropped += 1; } }) });
    expect(state.storage.sql.exec('SELECT id FROM schedule').toArray()).toEqual([]);
    expect(scheduler.nextWake()).not.toBe(NOW - 1 + HALF_HOUR);
    expect(lines).toEqual([expect.objectContaining({ hop: 'schedule_entry', ok: true, code: 'retired_kind', detail: 'heartbeat' })]);
    expect(dropped).toBe(1);
    expect(state.storage.sql.exec<{ outcome: string }>('SELECT outcome FROM schedule_runs ORDER BY fired_at DESC LIMIT 1').toArray()).toEqual([{ outcome: 'ok' }]);
  }));

  it('a one-shot follow-up wake row of the same kind goes the same way', async () => runInDurableObject(storage(), async (_instance, state) => {
    const scheduler = new Scheduler(state.storage.sql, state.storage, deps(NOW));
    await scheduler.schedule({ id: 'followup-wake:loop-1', kind: 'heartbeat', payloadRefs: { id: 'loop-1' }, occurrenceAt: NOW - 1, dueAt: NOW - 1, recurrence: null });
    await scheduler.dispatchDue({ heartbeat: retiredScheduleKind({ cancel: id => scheduler.cancel(id), log: () => undefined }) });
    expect(state.storage.sql.exec('SELECT id FROM schedule').toArray()).toEqual([]);
  }));

  it('a drain whose delete fails logs the failure and never throws, so the scheduler neither retries nor quarantines it', async () => {
    const lines: Line[] = [];
    const drain = retiredScheduleKind({ cancel: async () => { throw new Error('storage gone'); }, log: line => lines.push(line) });
    await expect(drain({ id: 'heartbeat-tick', kind: 'heartbeat', occurrence_at: NOW } as never)).resolves.toBeUndefined();
    expect(lines).toEqual([expect.objectContaining({ ok: false, code: 'retired_kind_drain_failed' })]);
  });
});

describe('a machine job of a retired kind', () => {
  const found: TaskResult = { status: 'done', summary: 'Checked.', findings: [{ text: 'Something moved.' }], proposals: [], left: [] };
  it('settles once, with no turn and no message, whether its worker reported or it parked', async () => {
    let settled = 0;
    const io = { trace: 't', current: async () => undefined, settle: () => { settled += 1; } };
    expect(await RETIRED_MACHINE_JOB.apply({} as never, found, io)).toBe('skipped');
    expect(await RETIRED_MACHINE_JOB.parked!({} as never, io)).toBe('skipped');
    expect(settled).toBe(2);
  });
});

describe('an owner object an older release left a heartbeat in', () => {
  const OWNER_ID = '5d1f3c2b-8a4e-4b6c-9d0e-1f2a3b4c5d6e';
  const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
  beforeEach(() => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
      const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
      if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
      if (fn === 'assert_channel_presence') return Response.json(true);
      if (fn === 'health_context_read') return Response.json(null);
      if (fn === 'set_owner_settings') return Response.json(true);
      return new Response('unexpected', { status: 500 });
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('one alarm pass deletes the tick, cancels its open check-back job, sends nothing, and arms no heartbeat again', async () => {
    const name = 'retired-heartbeat-owner';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      const now = Date.now();
      await new Scheduler(state.storage.sql, state.storage, deps(now)).schedule({ id: 'heartbeat-tick', kind: 'heartbeat', payloadRefs: { id: 'heartbeat-tick' }, occurrenceAt: now - 1, dueAt: now - 1, recurrence: { type: 'interval', every_ms: HALF_HOUR, phase_ms: 0 } });
      const book = jobBook(state.storage.sql, { now: Date.now, newId: () => 'job-hb', newToken: () => 'tok' });
      const made = enqueueMachine(book, { job: 'heartbeat', scope: 'loops', key: 'hb:1', surface: 'app', text: { title: 'Check the loops', goal: 'Check.', done_when: 'Checked.' }, items: [{ ref: 'loop-1', detail: 'Renew the passport' }], now, deadlineAt: now + HALF_HOUR }, []);
      expect(made.code).toBe('enqueued');
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      try {
        await owner.alarm();
        expect(state.storage.sql.exec("SELECT id FROM schedule WHERE kind = 'heartbeat'").toArray()).toEqual([]);
        expect(book.get(made.code === 'enqueued' ? made.job.id : '')?.status).toBe('cancelled');
        expect((state.storage.kv.get<FinalRecord[]>(FINAL_OUTBOX_KEY) ?? []).filter(record => record.heartbeat)).toEqual([]);
        await owner.alarm();
        expect(state.storage.sql.exec("SELECT id FROM schedule WHERE kind = 'heartbeat'").toArray()).toEqual([]);
      } finally { await state.storage.deleteAlarm(); }
    });
  });

  it('an event-brief sweep row an older release left is deleted when due, with no model call, and its open prep and update jobs are cancelled', async () => {
    const name = 'retired-brief-sweep-owner';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      await skipBaselines(state);
      const now = Date.now();
      await new Scheduler(state.storage.sql, state.storage, deps(now)).schedule({ id: 'event-brief-sweep', kind: 'pre_activity_spot', payloadRefs: { id: 'event-brief-sweep' }, occurrenceAt: now - 1, dueAt: now - 1, recurrence: { type: 'interval', every_ms: 10 * 60_000, phase_ms: 0 } });
      let n = 0;
      const book = jobBook(state.storage.sql, { now: Date.now, newId: () => `job-sweep-${(n += 1)}`, newToken: () => `tok-${n}` });
      const open = (['meeting_prep', 'update_sweep'] as const).map(job => enqueueMachine(book, { job, scope: 'calendar', key: `${job}:1`, surface: 'app', text: { title: 'Read the calendar', goal: 'Read.', done_when: 'Read.' },
        items: [{ ref: 'event-1', detail: 'Design review at 09:30' }], now, deadlineAt: now + HALF_HOUR }, []));
      expect(open.map(made => made.code)).toEqual(['enqueued', 'enqueued']);
      const models: string[] = [];
      const answered = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith(directory.SUPABASE_PROJECT_URL)) models.push(url);
        return answered(input, init);
      });
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      try {
        await owner.alarm();
        expect(state.storage.sql.exec("SELECT id FROM schedule WHERE kind = 'pre_activity_spot'").toArray()).toEqual([]);
        expect(open.map(made => made.code === 'enqueued' ? book.get(made.job.id)?.status : null)).toEqual(['cancelled', 'cancelled']);
        expect(state.storage.sql.exec<{ outcome: string }>("SELECT outcome FROM schedule_runs WHERE schedule_id = 'event-brief-sweep'").toArray()).toEqual([{ outcome: 'ok' }]);
        expect(models).toEqual([]);
        expect((state.storage.kv.get<FinalRecord[]>(FINAL_OUTBOX_KEY) ?? [])).toEqual([]);
        await owner.alarm();
        expect(state.storage.sql.exec("SELECT id FROM schedule WHERE id = 'event-brief-sweep'").toArray()).toEqual([]);
      } finally { await state.storage.deleteAlarm(); }
    });
  });

  it('a daytime memory pass an older release armed is removed when it comes due, with no model call; the nightly row stays', async () => {
    const name = 'retired-daytime-memory';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      const now = Date.now();
      await new Scheduler(state.storage.sql, state.storage, deps(now)).schedule({ id: MEMORY_DAYTIME_ID, kind: 'dreaming', payloadRefs: { id: MEMORY_DAYTIME_ID }, occurrenceAt: now - 1, dueAt: now - 1, recurrence: null });
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, MEMORY_NIGHTLY_SOURCE_UPDATES: '1' });
      try {
        await owner.alarm();
        expect(state.storage.sql.exec('SELECT id FROM schedule WHERE id = ?', MEMORY_DAYTIME_ID).toArray()).toEqual([]);
        expect(state.storage.sql.exec("SELECT id FROM schedule WHERE kind = 'dreaming'").toArray()).toEqual([{ id: NIGHTLY_ID }]);
        const runsTable = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'background_runs'").one().n > 0;
        expect(runsTable ? state.storage.sql.exec("SELECT kind FROM background_runs WHERE kind IN ('nightly', 'memory_daytime')").toArray() : []).toEqual([]);
      } finally { await state.storage.deleteAlarm(); }
    });
  });

  it('a check-back an older release queued, part of which already went, ends its run as partly sent, not "not sent"', async () => {
    const name = 'retired-heartbeat-partly-sent';
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      claimStore(state.storage.sql);
      ensureSchema(state.storage);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      const now = Date.now();
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS background_runs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, parent_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER)');
      state.storage.sql.exec("INSERT INTO background_runs (id, kind, status, summary, parent_id, started_at, ended_at) VALUES ('run-hb', 'heartbeat', 'running', NULL, NULL, ?, NULL)", now - 60_000);
      const record = { id: 'hb-partly', trace: 'hb-partly', payload: { chat_id: appSubjectFor(name), text: 'First part.\n\nSecond part.' }, ownerSubject: String(appSubjectFor(name)), doName: name,
        status: 'pending', dueAt: now - 1, createdAt: now - 60_000, attempts: 1, deliveredParts: 1,
        heartbeat: { id: 'heartbeat-tick', occurrence: now - 60_000, schedulerRunId: 'sr-1', runId: 'run-hb', loops: [] } } as unknown as FinalRecord;
      state.storage.kv.put(FINAL_OUTBOX_KEY, [record]);
      state.storage.kv.put(FINAL_OUTBOX_DUE_KEY, now - 1);
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      try {
        await owner.alarm();
        await vi.waitFor(() => expect(state.storage.sql.exec<{ status: string; summary: string | null }>("SELECT status, summary FROM background_runs WHERE id = 'run-hb'").toArray())
          .toEqual([{ status: 'failed', summary: 'heartbeat partly sent; the rest was not sent' }]), { timeout: 5_000, interval: 25 });
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
