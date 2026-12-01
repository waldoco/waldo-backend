import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { appSubjectFor } from '../src/channels/app-api';
import { episodeIndex, NIGHTLY_CATCH_UP_DELAY_MS, NIGHTLY_CATCH_UP_ID, NIGHTLY_CHUNKS, NIGHTLY_DAILY_CALLS, NIGHTLY_ID, NIGHTLY_THROUGH_KEY, OWNER_SAID } from '../src/channels/episodes';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';

// The nightly pass consolidates everything since the last pass that finished, so a night that failed or never ran is
// caught up, and a pass that fails leaves a consolidation-only catch-up that the scheduler retries.
const HOUR = 3_600_000, DAY = 24 * HOUR;
const model = vi.hoisted(() => ({ fail: false, failOn: '', asked: [] as string[], nights: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete({ request }: LLMGatewayRequest) {
    const done = (text: string) => ({ ok: true as const, data: { model: request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    const format = request.response_format?.name ?? 'reply';
    model.asked.push(format);
    if (format === 'claim_ops') {
      const said = JSON.stringify(request.messages);
      if (model.fail) throw new Error('synthetic provider outage');
      if (model.failOn && said.includes(model.failOn)) throw new Error('synthetic provider outage');
      model.nights.push(said);
      // Only the day's conversation grounds a claim; the memory the prompt also lists is what is already known.
      const conversation = said.split('<conversation>')[1]?.split('</conversation>')[0] ?? '';
      const add = [['Swims every Friday before work', 'I swim every Friday before work'], ['Has a sister called Mira', 'my sister is called Mira']]
        .filter(([, quote]) => conversation.includes(quote!)).map(([text, quote]) => ({ kind: 'fact', text, source: 'stated', evidence: `"${quote}"`, touches_forgotten: false, aliases: [], aliases_touch_forgotten: false }));
      return done(JSON.stringify({ add, corrections: [], seen: [], confirm: [], dismiss: [], forget_claims: [], forget_nodes: [], forget_topic: null }));
    }
    if (format === 'promotion') return done('{"constellations":[],"links":[],"promoted":[]}');
    return done('{}');
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2918';
const NOW = Date.parse('2026-10-13T03:00:00Z');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
beforeEach(() => {
  model.fail = false; model.failOn = ''; model.asked = []; model.nights = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'assert_channel_presence') return Response.json(false);
    return Response.json(true);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

type Run = Readonly<{ scheduler: Scheduler; state: DurableObjectState; fire: (id: string, at?: number) => Promise<void>; wake: (at: number) => Promise<void> }>;
const withOwner = (name: string, work: (run: Run) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    const realNow = Date.now;
    let now = NOW;
    Date.now = () => now;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      ensureSchema(state.storage); traceBook(state.storage.sql); claimStore(state.storage.sql);
      for (const [key, value] of Object.entries({ do_name: name, app_subject: String(appSubjectFor(name)), timezone: 'UTC', timezone_confirmed: true })) state.storage.kv.put(key, value);
      const owner = new OwnerDO(state, { ...env, ...directory, TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined });
      await (owner as unknown as { setup(channel: string): { ready: Promise<unknown> } }).setup('app').ready;
      state.storage.sql.exec('DELETE FROM schedule');
      const scheduler = new Scheduler(state.storage.sql, state.storage, productionDeps());
      const fire = async (id: string, at = now) => {
        now = at;
        await scheduler.schedule({ id, kind: 'dreaming', payloadRefs: { id }, occurrenceAt: now - 1000, dueAt: now - 1000, recurrence: null });
        state.storage.kv.put('owner_alarm_last_v1', 1);
        await owner.alarm();
        now += 1000;
      };
      // The owner's own alarm at a given time: it runs whatever the schedule holds due then, and nothing the test armed.
      const wake = async (at: number) => {
        now = at;
        state.storage.kv.put('owner_alarm_last_v1', 1);
        await owner.alarm();
        now += 1000;
      };
      await work({ scheduler, state, fire, wake });
    } finally { Date.now = realNow; quiet.mockRestore(); await state.storage.deleteAlarm(); }
  });
// The owner rows these tests seed are the owner's own words as the index that splits owner messages stores them.
const said = (state: DurableObjectState) => {
  const episodes = episodeIndex(state.storage.sql);
  episodes.add('app-1000007', OWNER_SAID, 'I swim every Friday before work', NOW - 2.5 * DAY);
  episodes.add('app-1000007-reply', 'waldo', 'Noted.', NOW - 2.5 * DAY + 1);
  episodes.add('app-1000008', OWNER_SAID, 'my sister is called Mira', NOW - 2 * HOUR);
};
const learned = (state: DurableObjectState) => claimStore(state.storage.sql).claims().map(claim => [claim.text, claim.source_ref, claim.verification_status]).sort();
const GROUNDED = [['Has a sister called Mira', 'owner, app-1000008', 'owner-grounded'], ['Swims every Friday before work', 'owner, app-1000007', 'owner-grounded']];

it('a night consolidates everything since the last pass that finished, so a missed night is caught up', async () => {
  await withOwner('nightly-catch-up-missed', async ({ state, fire }) => {
    state.storage.kv.put(NIGHTLY_THROUGH_KEY, NOW - 3 * DAY);
    said(state);
    await fire(NIGHTLY_ID);
    expect(model.nights).toHaveLength(1);
    expect(model.nights[0]).toContain('I swim every Friday before work');
    expect(learned(state)).toEqual(GROUNDED);
    expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 2 * HOUR);
  });
});

it('a night that cannot consolidate keeps its mark and arms a catch-up, which only consolidates and is retried when it fails', async () => {
  await withOwner('nightly-catch-up-retry', async ({ scheduler, state, fire, wake }) => {
    state.storage.kv.put(NIGHTLY_THROUGH_KEY, NOW - 3 * DAY);
    said(state);
    model.fail = true;
    await fire(NIGHTLY_ID);
    expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 3 * DAY);
    expect(learned(state)).toEqual([]);
    const armed = scheduler.read(NIGHTLY_CATCH_UP_ID)!;
    expect([armed.kind, armed.status, armed.recurrence]).toEqual(['dreaming', 'armed', null]);
    expect(armed.due_at).toBe(NOW + NIGHTLY_CATCH_UP_DELAY_MS);

    // Each catch-up runs on the owner's own wake when its row is due, so the failed calls' provider breaker has cooled down.
    model.asked = [];
    await wake(armed.due_at);
    expect(new Set(model.asked)).toEqual(new Set(['claim_ops']));
    const retry = scheduler.read(NIGHTLY_CATCH_UP_ID)!;
    expect([retry.status, retry.attempts]).toEqual(['armed', 1]);
    expect(retry.due_at).toBeGreaterThan(Date.now());

    model.fail = false; model.asked = [];
    await wake(retry.due_at);
    expect(new Set(model.asked)).toEqual(new Set(['claim_ops']));
    expect(learned(state)).toEqual(GROUNDED);
    expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 2 * HOUR);
  });
});

it('quiet days are not a backlog: the day count is from the oldest turn not yet consolidated', async () => {
  await withOwner('nightly-catch-up-quiet-days', async ({ state, fire }) => {
    const lines = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      state.storage.kv.put(NIGHTLY_THROUGH_KEY, NOW - 5 * DAY);
      episodeIndex(state.storage.sql).add('app-1000008', OWNER_SAID, 'my sister is called Mira', NOW - 2 * HOUR);
      await fire(NIGHTLY_ID);
      const nightly = lines.mock.calls.map(call => String(call[0])).filter(line => line.includes('"hop":"nightly_memory"')).map(line => JSON.parse(line) as { code?: string });
      expect(model.nights).toHaveLength(1);
      expect(nightly.map(entry => entry.code)).not.toContain('backlog');
    } finally { lines.mockRestore(); }
  });
});

it('a ten-day backlog is consolidated in full, oldest first, a bounded chunk count per pass, and the mark moves only on success', async () => {
  await withOwner('nightly-catch-up-ten-days', async ({ scheduler, state, fire, wake }) => {
    const lines = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // One long owner message a day, so each chunk holds exactly one day and the backlog needs ten consolidation calls.
      const days = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet'];
      state.storage.kv.put(NIGHTLY_THROUGH_KEY, NOW - 10 * DAY - 2 * HOUR);
      const episodes = episodeIndex(state.storage.sql);
      days.forEach((day, index) => episodes.add(`app-${2000000 + index}`, OWNER_SAID, `${day} journal: ${'quiet steady notes '.repeat(1300)}`, NOW - (10 - index) * DAY - HOUR));
      const passes: number[] = [];
      const count = async (run: () => Promise<void>) => { const before = model.nights.length; await run(); passes.push(model.nights.length - before); };
      // After the night itself, every catch-up runs on the owner's own wake at the time its row is due.
      const catchUp = () => count(() => wake(scheduler.read(NIGHTLY_CATCH_UP_ID)!.due_at));
      await count(() => fire(NIGHTLY_ID));
      const behind = lines.mock.calls.map(call => String(call[0])).filter(line => line.includes('"hop":"nightly_memory"')).map(line => JSON.parse(line) as { code?: string; detail?: string });
      expect(behind).toContainEqual(expect.objectContaining({ code: 'backlog', detail: '10 days behind' }));
      expect(scheduler.read(NIGHTLY_CATCH_UP_ID)?.status).toBe('armed');
      // The second day of this pass fails: the mark stays after the first, and the next pass resumes at the failed day.
      model.failOn = 'Echo journal';
      await catchUp();
      model.failOn = '';
      expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 7 * DAY - HOUR);
      // A catch-up that leaves a backlog arms the next one itself, soon, instead of waiting for the next night.
      for (let more = 0; more < 5 && scheduler.read(NIGHTLY_CATCH_UP_ID)?.status === 'armed'; more += 1) {
        expect(scheduler.read(NIGHTLY_CATCH_UP_ID)!.due_at).toBeLessThanOrEqual(Date.now() + NIGHTLY_CATCH_UP_DELAY_MS);
        await catchUp();
      }
      expect(scheduler.read(NIGHTLY_CATCH_UP_ID)).toBeNull();
      expect(passes.every(calls => calls <= NIGHTLY_CHUNKS)).toBe(true);
      expect(passes).toEqual([3, 1, 3, 3]);
      // Every day reached the model in a pass that finished it, once, oldest first; none was skipped.
      const firstNight = days.map(day => model.nights.findIndex(night => night.includes(`${day} journal`)));
      expect(firstNight).toEqual([...firstNight].sort((a, b) => a - b));
      expect(days.map(day => model.nights.filter(night => night.includes(`${day} journal`)).length)).toEqual(days.map(() => 1));
      expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - DAY - HOUR);
    } finally { lines.mockRestore(); }
  });
});

type Line = { ok: boolean; code?: string; detail?: string };
const nightlyLines = (lines: { mock: { calls: unknown[][] } }) => lines.mock.calls.map(call => String(call[0]))
  .filter(line => line.includes('"hop":"nightly_memory"')).map(line => JSON.parse(line) as Line);

it('a turn that always fails is narrowed to its own group and skipped with a Patrol line once its failures span a day; every other turn is learned', async () => {
  await withOwner('nightly-catch-up-poison', async ({ scheduler, state, fire, wake }) => {
    const lines = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      state.storage.kv.put(NIGHTLY_THROUGH_KEY, NOW - 3 * DAY);
      const episodes = episodeIndex(state.storage.sql);
      episodes.add('app-3000001', OWNER_SAID, 'Alpha note before', NOW - 2 * DAY - 2 * HOUR);
      episodes.add('app-3000002', OWNER_SAID, 'POISON turn', NOW - 2 * DAY - HOUR);
      episodes.add('app-3000003', OWNER_SAID, 'Bravo note after', NOW - 2 * DAY);
      model.failOn = 'POISON';
      let passes = 0;
      const night = async (at?: number) => { passes += 1; await fire(NIGHTLY_ID, at); };
      const drain = async () => {
        for (let more = 0; more < 12 && scheduler.read(NIGHTLY_CATCH_UP_ID)?.status === 'armed'; more += 1) { passes += 1; await wake(scheduler.read(NIGHTLY_CATCH_UP_ID)!.due_at); }
      };
      await night();
      await drain();
      // Within a day the failures only narrow the chunk: the turn before is learned, nothing is skipped, the mark waits.
      expect(model.nights.filter(night => night.includes('Alpha note before'))).toHaveLength(1);
      expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 2 * DAY - 2 * HOUR);
      expect(nightlyLines(lines).map(line => line.code)).not.toContain('chunk_quarantined');
      // The same day again (an outage looks like this): the turn fails alone a second time and is still not skipped.
      await night(NOW + 6 * HOUR);
      await drain();
      expect(nightlyLines(lines).map(line => line.code)).not.toContain('chunk_quarantined');
      expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 2 * DAY - 2 * HOUR);
      await night(NOW + DAY);
      await drain();
      const quarantined = nightlyLines(lines).filter(line => line.code === 'chunk_quarantined');
      expect(quarantined).toHaveLength(1);
      expect(quarantined[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/^1 turn skipped after \d+ failed attempts$/) });
      expect(model.nights.filter(night => night.includes('Bravo note after'))).toHaveLength(1);
      expect(model.nights.filter(night => night.includes('POISON'))).toEqual([]);
      expect(state.storage.kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 2 * DAY);
      // At most one failed call a pass: the provider breaker is shared with the owner's turns.
      expect(nightlyLines(lines).filter(line => line.code === 'provider_error').length).toBeLessThanOrEqual(passes);
    } finally { lines.mockRestore(); }
  });
});

it('a backlog bigger than the daily call cap stops at the cap, says so, and the next night resumes without skipping a turn', async () => {
  await withOwner('nightly-catch-up-cap', async ({ scheduler, state, fire, wake }) => {
    const lines = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const turns = NIGHTLY_DAILY_CALLS + 10;
      state.storage.kv.put(NIGHTLY_THROUGH_KEY, NOW - (turns + 1) * HOUR);
      const episodes = episodeIndex(state.storage.sql);
      for (let index = 0; index < turns; index += 1) episodes.add(`app-${4000000 + index}`, OWNER_SAID, `Entry ${index} journal: ${'quiet steady notes '.repeat(1300)}`, NOW - (turns - index) * HOUR);
      const calls = () => model.asked.filter(format => format === 'claim_ops').length;
      const drain = async () => {
        for (let more = 0; more < 20 && scheduler.read(NIGHTLY_CATCH_UP_ID)?.status === 'armed'; more += 1) await wake(scheduler.read(NIGHTLY_CATCH_UP_ID)!.due_at);
      };
      await fire(NIGHTLY_ID);
      await drain();
      expect(calls()).toBe(NIGHTLY_DAILY_CALLS);
      expect(scheduler.read(NIGHTLY_CATCH_UP_ID)).toBeNull();
      expect(nightlyLines(lines).filter(line => line.code === 'call_cap')).toHaveLength(1);
      // A night run again the same day (a scheduler retry) does not refill the budget.
      await fire(NIGHTLY_ID);
      expect(calls()).toBe(NIGHTLY_DAILY_CALLS);
      await fire(NIGHTLY_ID, NOW + DAY);
      await drain();
      expect(calls()).toBe(turns);
      const counts = Array.from({ length: turns }, (_, index) => model.nights.filter(night => night.includes(`Entry ${index} journal`)).length);
      expect(counts).toEqual(counts.map(() => 1));
    } finally { lines.mockRestore(); }
  });
});
