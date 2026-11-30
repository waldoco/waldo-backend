import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { NIGHTLY_ID } from '../src/channels/episodes';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { COST_MONTH_KEY } from '../src/observability/cost-rollup';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// The monthly hard stop on Waldo's own work and the welcome build's settle, through the real owner object. Amounts and ids
// are synthetic.
const model = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    model.requests.push(JSON.stringify(request));
    return { ok: true as const, data: { model: request.request.model, text: '{"outcome":"silent","reason":"nothing to say"}', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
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
const ownerOf = (state: DurableObjectState) => new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, ONE_LOOP: '1' });
const nightly = async (name: string, usd: number) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  const scheduler = seed(state, name);
  state.storage.kv.put(COST_MONTH_KEY, { month: '2026-11', usd });
  await scheduler.schedule({ id: NIGHTLY_ID, kind: 'dreaming', payloadRefs: { id: NIGHTLY_ID }, occurrenceAt: NOW - 1_000, dueAt: NOW - 1_000 });
  const owner = ownerOf(state);
  try {
    await state.storage.deleteAlarm();
    await owner.alarm();
    const hops = state.storage.sql.exec<{ hop: string; note: string | null }>("SELECT hop, note FROM trace_log WHERE hop IN ('spend_hard_stop', 'machine_turn')").toArray();
    const told = state.storage.sql.exec<{ id: string; kind: string }>('SELECT id, kind FROM told_today').toArray();
    return { hops, told };
  } finally { await state.storage.deleteAlarm(); }
});

describe('the monthly hard stop through the owner object', () => {
  it('past the stop, a scheduled job Waldo starts on its own does not run, and the owner\'s activity log hears it once', async () => {
    const stopped = await nightly('spend-stop-over', 60);
    expect(stopped.hops.map(row => row.hop)).toContain('spend_hard_stop');
    expect(stopped.hops.some(row => row.hop === 'machine_turn' && (row.note ?? '').includes('nightly'))).toBe(false);
    expect(stopped.told).toEqual([{ id: 'spend-stop:2026-11-30', kind: 'declined' }]);
  });

  it('under the stop, the same job runs', async () => {
    const ran = await nightly('spend-stop-under', 10);
    expect(ran.hops.map(row => row.hop)).not.toContain('spend_hard_stop');
    expect(ran.hops.some(row => row.hop === 'machine_turn')).toBe(true);
    expect(ran.told).toEqual([]);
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
