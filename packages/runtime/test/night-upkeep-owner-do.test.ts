import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { episodeIndex, NIGHTLY_ID, OWNER_SAID } from '../src/channels/episodes';
import { traceBook } from '../src/channels/harness';
import { claimStore, NIGHTLY_MEMORY_INSTRUCTION } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { MEMORY_PASS_ORIGIN } from '../src/tasks/profiles';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// The night's memory upkeep and the calendar safety poll through the real owner object under ONE_LOOP. Every person, address
// and event is synthetic.
const model = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    model.requests.push(JSON.stringify(request));
    // A loop run ends with nothing to send.
    const ends = JSON.stringify(request).includes('This run:') && request.request.tools?.some(tool => tool.name === 'end_run');
    return { ok: true as const, data: { model: request.request.model, text: ends ? '' : 'Nothing to say.', ...(ends ? { tool_calls: [{ call_id: 'end', name: 'end_run', arguments: '{"outcome":"nothing_to_send","reason":"nothing to say"}' }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '7c1e2d30-5a4b-4c6d-8e9f-0a1b2c3d4e5f';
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

describe('the night\'s memory upkeep under ONE_LOOP', () => {
  it('a due night review writes the memory pass as a worker job, and the old nightly row no longer consolidates in the object', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('night-upkeep')), async (_instance, state) => {
      const scheduler = seed(state, 'night-upkeep');
      const episodes = episodeIndex(state.storage.sql);
      episodes.add('app-1', OWNER_SAID, 'I moved to Lisbon last week', NOW - 3 * 3_600_000);
      episodes.add('app-1-reply', 'waldo', 'Noted: Lisbon.', NOW - 3 * 3_600_000 + 1);
      await loopJobs(state.storage.sql, scheduler, Date.now).arm({ id: 'life_review:night:2026-11-30', kind: 'life_review', due_at: NOW - 1_000, note: 'The night review.', set_by: 'baseline' });
      await scheduler.schedule({ id: NIGHTLY_ID, kind: 'dreaming', payloadRefs: { id: NIGHTLY_ID }, occurrenceAt: NOW - 1_000, dueAt: NOW - 1_000 });
      const owner = ownerOf(state);
      try {
        await state.storage.deleteAlarm();
        await owner.alarm();
        const jobs = state.storage.sql.exec<{ origin: string }>('SELECT origin FROM task_jobs').toArray().map(row => row.origin);
        expect(jobs).toContain(MEMORY_PASS_ORIGIN);
        expect(model.requests.some(sent => sent.includes(JSON.stringify(NIGHTLY_MEMORY_INSTRUCTION.slice(0, 60)).slice(1, -1)))).toBe(false);
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});

describe('the calendar safety poll under ONE_LOOP', () => {
  it('polls a calendar the owner reads that never got a watch, and refuses a poll for one outside the read set', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('calendar-poll')), async (_instance, state) => {
      seed(state, 'calendar-poll');
      await state.storage.put('google:accounts', [{ id: 'owner@example.test', email: 'owner@example.test', refresh_token: 'synthetic-refresh', scopes: ['https://www.googleapis.com/auth/calendar.readonly'] }]);
      state.storage.kv.put('realtime_calendars_v1', { 'owner@example.test': ['primary'] });
      const owner = ownerOf(state);
      const event = { id: 'evt-9', title: 'Dentist', start: new Date(NOW + 86_400_000).toISOString(), end: new Date(NOW + 90_000_000).toISOString(), all_day: false, status: 'confirmed', created: new Date(NOW - 86_400_000).toISOString(), etag: 'e9' };
      const asked: string[] = [];
      const google = { mailFactsPage: async () => { throw new Error('unused'); }, calendarDelta: async (calendarId: string) => { asked.push(calendarId); return { state: 'delta' as const, sync_token: 'sync-9', events: [event] }; } };
      const landed: unknown[] = [];
      const setup = (owner as unknown as { setup(channel: string): unknown }).setup.bind(owner);
      (owner as unknown as { setup(channel: string): unknown }).setup = (channel: string) => ({ ...(setup(channel) as object), ingressGoogle: async () => google, calendarFactsLanded: async (facts: readonly unknown[]) => { landed.push(...facts); } });
      const poll = (calendar: string, n: number) => ({ v: 1 as const, trace_id: `trace-poll-${n}`, do_name: 'calendar-poll', source: 'gcal' as const, dedupe_key: `gcal_poll:owner@example.test:${calendar}:${n}`, received_at: NOW, payload: { poll: true as const, account: 'owner@example.test', calendar_id: calendar } });
      expect(await owner.appendIngress([poll('other', 1)])).toMatchObject({ state: 'applied', facts: 0 });
      expect(asked).toEqual([]);
      expect(await owner.appendIngress([poll('primary', 2)])).toMatchObject({ state: 'applied', facts: 1 });
      expect(landed).toEqual([expect.objectContaining({ kind: 'calendar', event_id: 'evt-9', title: 'Dentist' })]);
    });
  });
});
