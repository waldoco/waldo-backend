import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { NIGHTLY_ID } from '../src/channels/episodes';
import { COST_MONTH_KEY } from '../src/observability/cost-rollup';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { loopJobs } from '../src/tasks/loop-jobs';
import { OPENAI_PROVIDER, OWNER_MODELS } from '@waldo/contracts';
import type { AppInboxRecord } from '../src/channels/app-inbox';
import { presenceAuthority } from './helpers/directory-presence';

// The month's spend line on Waldo's own work (past it, that work runs on the small model) and the welcome build's settle,
// through the real owner object. Amounts and ids are synthetic.
const model = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const { isNotePass, notePassDone } = await import('./helpers/note-pass');
    if (isNotePass(request.request)) return notePassDone(request.request.model);
    model.requests.push(JSON.stringify(request));
    // A loop run ends with nothing to send.
    const ends = JSON.stringify(request).includes('This run:') && request.request.tools?.some(tool => tool.name === 'end_run');
    return { ok: true as const, data: { model: request.request.model, text: ends ? '' : 'Nothing to say.', ...(ends ? { tool_calls: [{ call_id: 'end', name: 'end_run', arguments: '{"outcome":"nothing_to_send","reason":"nothing to say"}' }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '2f8a6c40-1b3d-4e5f-9a7b-6c5d4e3f2a1b';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const NOW = Date.parse('2026-11-30T03:05:00Z');

beforeEach(() => {
  model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    if (fn === 'owner_runtime_authority') { const asked = JSON.parse(String(init?.body)) as { p_do_name: string }; return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' }); }
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'app_session_authority') { const asked = JSON.parse(String(init?.body)) as Record<string, string>; return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 }); }
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const seed = (state: DurableObjectState, name: string) => {
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name);
  state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  return new Scheduler(state.storage.sql, state.storage, productionDeps());
};
const ownerOf = (state: DurableObjectState, unlimited?: string) => new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined,
  ...(unlimited === undefined ? {} : { SPEND_UNLIMITED_OWNERS: unlimited }) });
const PRINCIPAL = `prn_${OWNER_ID.replaceAll('-', '')}`;
const ownWork = async (name: string, usd: number, unlimited?: string) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  const scheduler = seed(state, name);
  state.storage.kv.put('owner_principal_ref', PRINCIPAL);
  state.storage.kv.put(COST_MONTH_KEY, { month: '2026-11', usd });
  await scheduler.schedule({ id: NIGHTLY_ID, kind: 'dreaming', payloadRefs: { id: NIGHTLY_ID }, occurrenceAt: NOW - 1_000, dueAt: NOW - 1_000 });
  await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'follow_up:spend:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
  const owner = ownerOf(state, unlimited);
  try {
    await state.storage.deleteAlarm();
    await owner.alarm();
    const hops = state.storage.sql.exec<{ hop: string; note: string | null; trace: string }>("SELECT hop, note, trace FROM trace_log WHERE hop IN ('spend_small_model', 'one_loop', 'machine_turn')").toArray();
    // The loop's own silent outcome is told too; only the spend line's notice is asserted here.
    const told = state.storage.sql.exec<{ id: string; kind: string }>("SELECT id, kind FROM told_today WHERE id LIKE 'spend-line:%'").toArray();
    const loopModels = model.requests.filter(text => text.includes('Check whether the deck went out.')).map(text => (JSON.parse(text) as { request: { model: string } }).request.model);
    return { crossed: hops.some(row => row.hop === 'spend_small_model'), nightlyRan: hops.some(row => row.hop === 'machine_turn' && row.trace.startsWith(`${NIGHTLY_ID}:`)), held: hops.some(row => row.hop === 'one_loop' && row.note === 'held_spend'), told, loopRan: loopModels.length > 0, loopModels: [...new Set(loopModels)] };
  } finally { await state.storage.deleteAlarm(); }
});

const CHAT = OWNER_MODELS[OPENAI_PROVIDER].chat, SMALL = OWNER_MODELS[OPENAI_PROVIDER].auxiliary;

describe('the month\'s spend line through the owner object', () => {
  it('past the line, a loop run and a scheduled job Waldo starts still run, the loop run on the small model, and the owner\'s activity log hears it once', async () => {
    const past = await ownWork('spend-line-over', 60);
    expect(past).toMatchObject({ crossed: true, held: false, nightlyRan: true, loopRan: true, loopModels: [SMALL] });
    expect(past.told).toEqual([{ id: 'spend-line:2026-11', kind: 'did' }]);
  });

  it('past the line, an owner on the unlimited list keeps the chat model, with nothing told', async () => {
    const ran = await ownWork('spend-line-unlimited', 60, OWNER_ID);
    expect(ran).toMatchObject({ crossed: false, held: false, nightlyRan: true, loopRan: true, loopModels: [CHAT], told: [] });
  });

  it('an owner exempt for one month keeps the chat model in it and takes the small one in any other', async () => {
    expect(await ownWork('spend-line-month', 60, `${OWNER_ID}@2026-11`)).toMatchObject({ crossed: false, loopModels: [CHAT] });
    model.requests = [];
    expect(await ownWork('spend-line-other-month', 60, `${OWNER_ID}@2026-10`)).toMatchObject({ crossed: true, loopModels: [SMALL] });
  });

  it('a malformed unlimited list exempts nobody: the small model runs', async () => {
    const past = await ownWork('spend-line-malformed', 60, `${OWNER_ID};someone`);
    expect(past).toMatchObject({ crossed: true, nightlyRan: true, loopModels: [SMALL] });
  });

  it('under the line, the same loop run and job run on the chat model', async () => {
    const ran = await ownWork('spend-line-under', 10);
    expect(ran).toMatchObject({ crossed: false, held: false, nightlyRan: true, loopRan: true, loopModels: [CHAT], told: [] });
  });
});

describe('the log lines of a loop run', () => {
  const lines = async (name: string, usd: number) => {
    const printed: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((text: unknown) => { try { printed.push(JSON.parse(String(text)) as Record<string, unknown>); } catch { /* not a log line */ } });
    try { await ownWork(name, usd); } finally { spy.mockRestore(); }
    return { starts: printed.filter(line => line.event === 'loop_run_start'), served: printed.filter(line => line.event === 'model_served') };
  };

  it('a run that starts logs its trigger and owner object, and its model call logs who served it', async () => {
    const { starts, served } = await lines('log-lines-run', 10);
    expect(starts).toEqual([{ event: 'loop_run_start', trace: expect.stringMatching(/^loop_/), trigger: 'timer', held: null, do_name: 'log-lines-run' }]);
    expect(served).toEqual([expect.objectContaining({ owner: 'log-lines-run', provider: 'openai', model: CHAT, role: 'loop', fallback: false })]);
    expect(JSON.stringify(served)).not.toContain('deck');
  });

  it('a run past the spend line starts unheld and logs the small model serving it', async () => {
    const { starts, served } = await lines('log-lines-small', 60);
    expect(starts).toEqual([expect.objectContaining({ trigger: 'timer', held: null, do_name: 'log-lines-small' })]);
    expect(served).toEqual([expect.objectContaining({ owner: 'log-lines-small', model: SMALL, role: 'loop' })]);
  });
});

describe('the owner\'s own turn past the spend line', () => {
  it('runs on the chat model, as under it, for an owner on the list or not', async () => {
    for (const [name, unlimited] of [['spend-turn-capped', undefined], ['spend-turn-unlimited', OWNER_ID]] as const) {
      model.requests = [];
      await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
        seed(state, name);
        state.storage.kv.put('owner_principal_ref', PRINCIPAL);
        state.storage.kv.put(COST_MONTH_KEY, { month: '2026-11', usd: 60 });
        const owner = ownerOf(state, unlimited);
        try {
          const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST',
            headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'd'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ client_message_id: `${name}-01`, text: 'What is on today?' }) }));
          expect(sent.status).toBe(202);
          const { message_id: id } = await sent.json() as { message_id: string };
          await vi.waitFor(() => expect(state.storage.kv.get<AppInboxRecord>(`app:inbox-record:${id}`)?.state).toBe('completed'), { timeout: 10_000, interval: 20 });
          const models = model.requests.map(text => (JSON.parse(text) as { request: { model: string; response_format?: unknown } }).request).filter(request => !request.response_format).map(request => request.model);
          expect(models.length, name).toBeGreaterThan(0);
          expect(new Set(models), name).toEqual(new Set([OWNER_MODELS[OPENAI_PROVIDER].chat]));
        } finally { await state.storage.deleteAlarm(); }
      });
    }
  });
});

describe('a welcome build an earlier release left building', () => {
  it('is finished once when the app runtime starts, and a second start leaves it as it is', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('welcome-settle')), async (_instance, state) => {
      seed(state, 'welcome-settle');
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS welcome_builds (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL, finished_at INTEGER, stages_json TEXT NOT NULL, nodes INTEGER NOT NULL DEFAULT 0)');
      state.storage.sql.exec('INSERT INTO welcome_builds (id, started_at, finished_at, stages_json, nodes) VALUES (1, ?, NULL, ?, 0)', NOW - 86_400_000, JSON.stringify({}));
      const owner = ownerOf(state) as unknown as { setup(channel: string): unknown; runtimes: Record<string, unknown> };
      owner.setup('app');
      const finished = () => state.storage.sql.exec<{ finished_at: number | null }>('SELECT finished_at FROM welcome_builds WHERE id = 1').one().finished_at;
      expect(finished()).toBe(NOW);
      delete owner.runtimes.app;
      vi.setSystemTime(NOW + 60_000);
      owner.setup('app');
      expect(finished()).toBe(NOW);
    });
  });
});
