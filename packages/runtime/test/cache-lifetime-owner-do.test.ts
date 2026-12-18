import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { LAST_RUN_KEY } from '../src/llm/cache-lifetime';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { loopJobs } from '../src/tasks/loop-jobs';
import { presenceAuthority } from './helpers/directory-presence';
import { peoplePassSettled } from './helpers/people-pass';

// A run Waldo starts keeps the owner's cache an hour only when the owner's next run is likely within it: an alarm due within
// the hour, or a previous run in the last hour. Otherwise the hour write is never read back, so it keeps five minutes.
const model = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    model.requests.push(JSON.stringify(request));
    const ends = JSON.stringify(request).includes('This run:') && request.request.tools?.some(tool => tool.name === 'end_run');
    return { ok: true as const, data: { model: request.request.model, text: ends ? '' : 'Nothing to say.', ...(ends ? { tool_calls: [{ call_id: 'end', name: 'end_run', arguments: '{"outcome":"nothing_to_send","reason":"nothing to say"}' }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '5b1e7c20-3d4f-4a6b-8c9d-0e1f2a3b4c5d';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const NOW = Date.parse('2026-12-16T03:05:00Z');
const MINUTE = 60_000;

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

const loopRun = async (name: string, setup: { lastRunAgo?: number; nextDueIn?: number }) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name);
  state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  state.storage.kv.put('owner_principal_ref', `prn_${OWNER_ID.replaceAll('-', '')}`);
  if (setup.lastRunAgo !== undefined) await state.storage.put(LAST_RUN_KEY, { at: NOW - setup.lastRunAgo, hour: false });
  const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
  const jobs = loopJobs(state.storage.sql, scheduler, Date.now);
  await peoplePassSettled(jobs);
  await jobs.arm({ id: 'follow_up:cache:0', kind: 'follow_up', due_at: NOW - 1_000, note: 'Check whether the deck went out.', set_by: 'model' });
  if (setup.nextDueIn !== undefined) await jobs.arm({ id: 'follow_up:cache:1', kind: 'follow_up', due_at: NOW + setup.nextDueIn, note: 'Ask about the offsite.', set_by: 'model' });
  const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', ANTHROPIC_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined });
  try {
    await owner.alarm();
    const runs = model.requests.filter(text => text.includes('Check whether the deck went out.')).map(text => (JSON.parse(text) as { request: { cache_profile?: string; owner_cache_minutes?: boolean } }).request);
    return { ran: runs.length > 0, profiles: [...new Set(runs.map(request => request.cache_profile))], minutes: [...new Set(runs.map(request => request.owner_cache_minutes === true))], lastRun: (await state.storage.get<{ at: number }>(LAST_RUN_KEY))?.at };
  } finally { await state.storage.deleteAlarm(); }
});

describe('the owner cache lifetime of a run Waldo starts', () => {
  it('keeps five minutes when nothing is due within the hour and the last run was longer ago', async () => {
    const run = await loopRun('owner:cache-quiet', { lastRunAgo: 3 * 60 * MINUTE, nextDueIn: 3 * 60 * MINUTE });
    expect(run).toMatchObject({ ran: true, profiles: ['scheduled'], minutes: [true], lastRun: NOW });
  });

  it('keeps five minutes on the owner\'s first run with nothing else due', async () => {
    expect(await loopRun('owner:cache-first', {})).toMatchObject({ ran: true, minutes: [true] });
  });

  it('keeps an hour when the previous run started within the hour', async () => {
    expect(await loopRun('owner:cache-busy', { lastRunAgo: 20 * MINUTE })).toMatchObject({ ran: true, profiles: ['scheduled'], minutes: [false] });
  });

  it('keeps an hour when the next run is due within the hour', async () => {
    expect(await loopRun('owner:cache-due', { lastRunAgo: 3 * 60 * MINUTE, nextDueIn: 30 * MINUTE })).toMatchObject({ ran: true, minutes: [false] });
  });
});
