import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CalendarItem } from '../src/connectors/google';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { HEALTH_RECOMPUTE_WINDOW_MS } from '../src/health/recompute';
import { HEALTH_TRIGGER_ID } from '../src/scheduler/retired-kinds';
import { notifyOwnerHealthSamples } from '../src/health/zone-change-route';
import { setHealthModelUse } from '../src/ingress/health-consent';
import { inboxFactBodySchema } from '@waldo/contracts';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';
import { armAlarm } from '../src/scheduler/alarm-slot';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// An upload on the real owner object: the recompute writes the rows, the wake check reads them back, and the one trigger
// path decides with the model whether a card goes up. The database, Google and the model are fakes. The plane keeps what
// the writer was given, with the day's sleep debt and drivers set by the test, so each case names what the rows say.
const SECRET = 'router-secret-fixture-0000000000';
const OWNER_ID = '5b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const NOW = Date.parse('2026-10-21T08:00:00Z'); // 13:30 in Kolkata
const TODAY = '2026-10-21';
const LEAKS = ['183.5', '91.5', '41.5', '63.5'];
const REVIEW: CalendarItem = { id: 'gcal-review-1', title: 'Quarterly board review', status: 'confirmed', start: '2026-10-21T17:00:00+05:30', end: '2026-10-21T18:30:00+05:30', all_day: false, etag: 'r1' };
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const plane = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(), debt: new Map<string, number>(), drivers: new Map<string, string[]>(), consent: true,
  event: null as unknown, requests: [] as LLMGatewayRequest[], decision: '' as string,
  calls: [] as string[], written: [] as Record<string, unknown>[], settings: null as unknown,
  // Added to the newest day's resting heart rate, so a later upload can carry a different reading for today.
  restingShift: 0,
}));
vi.mock('../src/connectors/google', async load => {
  const original = await load<typeof import('../src/connectors/google')>();
  return { ...original, googleClient: (_app: unknown, _tokens: unknown, _fetch: unknown, _health: unknown, account: unknown) => ({
    account, events: async () => (plane.event ? [plane.event] : []),
    calendarPage: async () => ({ events: plane.event ? [plane.event] : [], next_page_token: null, fetched_count: 1, account, observed_at: new Date().toISOString() }),
    event: async () => plane.event, changedEvents: async () => [], newMail: async () => [],
  }) };
});
vi.mock('../src/channels/telegram-api', async load => ({ ...await load<typeof import('../src/channels/telegram-api')>(), createTelegramCaller: () => async () => true }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    plane.requests.push(request);
    const format = request.request.response_format?.name;
    const text = format === 'health_proposal' ? plane.decision : format === 'task_source_scope' ? '{"decision":"retain","sources":[]}' : 'SKIP';
    return { ok: true, data: { model: request.request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const CONFIG = { ...env, WALDO_OWNER_TELEGRAM_ID: '7', WALDO_OWNER_TIMEZONE: 'Asia/Kolkata', TELEGRAM_BOT_TOKEN: '7:synthetic-fixture', OPENAI_API_KEY: 'synthetic-fixture',
  GOOGLE_CLIENT_ID: 'synthetic-client', GOOGLE_CLIENT_SECRET: 'synthetic-secret', WALDO_ROUTER_HMAC_SECRET: SECRET, SUPABASE_PROJECT_URL: 'https://edge.test', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable' };
const move = JSON.stringify({ kind: 'propose', action: 'move', item: 'e1', start: '2026-10-21T19:00', end: '2026-10-21T20:30', title: null, block: null, notify_guests: false, reason: 'A later slot gives you a slower afternoon.' });

const series = (to: string) => ({
  access: 'granted', read_at: new Date().toISOString(),
  sources: [{ source: 'apple', consent_epoch: 1, truncated: false, samples: Array.from({ length: 25 }, (_, i) => {
    const day = addDays(to, -i), start_at = `${addDays(day, -1)}T17:30:00.000Z`, end_at = `${day}T01:30:00.000Z`;
    return [
      { signal: 'sleep_duration', day, start_at, end_at, timezone: 'Asia/Kolkata', value: 440 + (i % 5) * 6, method: 'asleep_duration' },
      { signal: 'sleep_midpoint', day, start_at, end_at, timezone: 'Asia/Kolkata', value: 180 + (i % 3) * 7 },
      { signal: 'overnight_hrv', day, start_at, end_at, timezone: 'Asia/Kolkata', value: 52 + (i % 4) * 3, method: 'rmssd' },
      { signal: 'resting_heart_rate', day, start_at: `${day}T03:00:00.000Z`, end_at: `${day}T04:00:00.000Z`, timezone: 'Asia/Kolkata', value: 55 + (i % 2) + (i === 0 ? plane.restingShift : 0) },
    ];
  }).flat() }],
});
const pillar = { score: 60, zone: 'good', algorithm_version: 'recovery.candidate.v1', activation: 'candidate_unaccepted' };
const debtOf = (minutes: number) => ({ state: 'available', debt_minutes: minutes, need_basis: 'own_average', algorithm_version: 'sleep-debt.v1', activation: 'candidate_unaccepted' });
// Four days of stored debt, newest first: building today, and not already building the day before.
const building = (today: number, ...earlier: number[]) => { [today, ...earlier].forEach((minutes, i) => plane.debt.set(addDays(TODAY, -i), minutes)); };

let sequence = 0;
const printed: string[] = [];
beforeEach(() => {
  plane.rows.clear(); plane.debt.clear(); plane.drivers.clear(); plane.consent = true; plane.event = REVIEW; plane.requests = []; printed.length = 0;
  plane.calls = []; plane.written = []; plane.settings = null; plane.restingShift = 0;
  plane.decision = move;
  for (const day of [-3, -2]) plane.rows.set(addDays(TODAY, day), { recovery: pillar, form: pillar, weight: { reason: 'calendar_demand_unavailable' } });
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, string | number> : {};
    const payload = typeof body.p_payload === 'string' ? JSON.parse(body.p_payload) as Record<string, unknown> : {};
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: body.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn) plane.calls.push(fn);
    if (fn === 'health_series_read') return Response.json(series(String(payload.to)));
    if (fn === 'health_settings_read') return Response.json(plane.settings);
    if (fn === 'health_context_write') {
      const day = String(payload.day);
      plane.written.push(payload);
      plane.rows.set(day, { recovery: payload.recovery, form: payload.form, weight: payload.weight });
      return Response.json({ written: true, changed: [] });
    }
    if (fn === 'health_scores_read') {
      const day = String(payload.day), row = plane.rows.get(day), debt = plane.debt.get(day);
      return Response.json(row ? { scores: { day, timezone: 'Asia/Kolkata', compiled_at: new Date().toISOString(), freshness: 'fresh', ...row, ...(debt === undefined ? {} : { sleep_debt: debtOf(debt) }) } } : { unavailable: 'no_readings' });
    }
    if (fn === 'health_context_read') {
      const day = [...plane.rows.keys()].sort().at(-1), row = day ? plane.rows.get(day) : undefined;
      return Response.json(plane.consent && day && row ? { context: { id: day, day, ...row, drivers: plane.drivers.get(day) ?? [], confidence: 0.8, freshness: 'fresh', tags: [], compiled_at: new Date().toISOString(), basis: [{ source: 'apple', consent_epoch: 1 }] }, previous: null } : null);
    }
    if (fn === 'assert_channel_presence' || fn === 'set_owner_settings') return Response.json(true);
    return fn ? Response.json(null) : new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

const dump = (state: DurableObjectState) => JSON.stringify([
  state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray().map(({ name }) => [name, state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray()]),
  [...state.storage.kv.list()],
]);
type Owner = { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };
const withOwner = (work: (o: { state: DurableObjectState; upload(): Promise<void>; finished(): Promise<void>; pass(): Promise<void>; recompute(): Promise<void> }) => Promise<void>, config: object = CONFIG) => {
  const doName = `health-wakes-do-${sequence++}`;
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(doName)), async (_i, state) => {
    ensureSchema(state.storage);
    state.storage.kv.put('do_name', doName); state.storage.kv.put('telegram_subject', '7');
    await state.storage.put('origin', 'https://fixture.invalid');
    await state.storage.put('google:accounts', [{ id: 'local:owner@example.test', email: 'owner@example.test', refresh_token: 'synthetic-offline-only', scopes: ['https://www.googleapis.com/auth/calendar.events'] }]);
    const owner = new OwnerDO(state, config as never) as unknown as Owner;
    const owners = { idFromName: (name: string) => name as never, get: () => ({ fetch: (request: Request) => owner.fetch(request) }) };
    const upload = () => notifyOwnerHealthSamples(owners, SECRET, doName);
    // An upload whose readings include a workout that just ended (WORKOUT_WAKE).
    const finished = () => notifyOwnerHealthSamples(owners, SECRET, doName, 'readings', false, true);
    const pass = async () => { await armAlarm(state.storage, Date.now()); await state.storage.deleteAlarm(); state.storage.kv.put('owner_alarm_last_v1', 0); await owner.alarm(); };
    // One upload and the recompute window it arms, run through the real scheduler.
    const recompute = async () => { await upload(); vi.setSystemTime(Date.now() + HEALTH_RECOMPUTE_WINDOW_MS); await pass(); };
    try { await work({ state, upload, finished, pass, recompute }); } finally { await state.storage.deleteAlarm(); }
  });
};
const evaluations = () => plane.requests.filter(r => r.request.response_format?.name === 'health_proposal');
const runs = (state: DurableObjectState) => state.storage.sql.exec<{ local_day: string; outcome: string; approval_id: string | null }>('SELECT local_day, outcome, approval_id FROM health_trigger_runs').toArray();
const wakes = (state: DurableObjectState) => state.storage.sql.exec<{ day: string; reason: string; taken: number }>('SELECT day, reason, taken FROM health_trigger_wakes ORDER BY reason').toArray();
const healthFacts = (state: DurableObjectState) => state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox_facts WHERE dedupe_key LIKE 'health_changed:%' ORDER BY seq").toArray().map(row => inboxFactBodySchema.parse(JSON.parse(row.body)));
const factsRunArmed = (state: DurableObjectState) => state.storage.sql.exec("SELECT id FROM loop_timer_notes WHERE status = 'armed' AND id LIKE 'facts:%'").toArray().length > 0;
const triggerEntry = (state: DurableObjectState) => state.storage.sql.exec('SELECT kind FROM schedule WHERE id = ?', HEALTH_TRIGGER_ID).toArray();

describe('a wake beyond a zone change, on the owner object', () => {
  it('notes sleep debt building as one wake for the day, with no figure kept', async () => {
    building(183.5, 91.5, 41.5, 63.5);
    await withOwner(async ({ state, recompute }) => {
      await recompute();
      expect(wakes(state)).toEqual([{ day: TODAY, reason: 'sleep_debt_building', taken: 0 }]);
      for (const leak of LEAKS) for (const [where, text] of [['tables and storage', dump(state)], ['printed lines', printed.join('\n')]] as const) expect(text, `${leak} in ${where}`).not.toContain(leak);
    });
  });

  it('notes one wake for a day however many uploads find the same debt', async () => {
    building(183.5, 91.5, 41.5, 63.5);
    await withOwner(async ({ state, recompute }) => {
      await recompute();
      await recompute();
      await recompute();
      expect(wakes(state)).toEqual([{ day: TODAY, reason: 'sleep_debt_building', taken: 0 }]);
    });
  });

  it('wakes nothing when the stored rows show no change', async () => {
    building(91.5, 91.5, 91.5, 91.5);
    await withOwner(async ({ state, pass, recompute }) => {
      await recompute();
      await pass();
      expect([wakes(state), triggerEntry(state), evaluations()]).toEqual([[], [], []]);
    });
  });

  it('wakes nothing once model-use consent is withdrawn, though the rows still say the debt is building', async () => {
    building(183.5, 91.5, 41.5, 63.5);
    plane.consent = false;
    await withOwner(async ({ state, pass, recompute }) => {
      await recompute();
      await pass();
      expect([wakes(state), triggerEntry(state), evaluations()]).toEqual([[], [], []]);
    });
  });

  it('notes a wake on a driver that appeared since the last row', async () => {
    plane.rows.set(addDays(TODAY, -1), { recovery: pillar, form: pillar, weight: { reason: 'calendar_demand_unavailable' } });
    plane.drivers.set(TODAY, ['wrist temperature above usual']);
    await withOwner(async ({ state, recompute }) => {
      await recompute();
      expect(wakes(state)).toEqual([{ day: TODAY, reason: 'driver_appeared', taken: 0 }]);
    });
  });

  it('notes the debt with health proposals off too: that setting changes how Waldo speaks, not what it sees', async () => {
    building(183.5, 91.5, 41.5, 63.5);
    await withOwner(async ({ state, recompute }) => {
      state.storage.sql.exec('CREATE TABLE IF NOT EXISTS schedule_preferences (kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL)');
      state.storage.sql.exec("INSERT INTO schedule_preferences (kind, enabled) VALUES ('health_proposals', 0)");
      await recompute();
      expect([wakes(state), triggerEntry(state)]).toEqual([[{ day: TODAY, reason: 'sleep_debt_building', taken: 0 }], []]);
    });
  });
});

describe('a recompute that changed a day, as a fact for the loop', () => {
  it('lands each day it wrote anew as a fact with no zone change needed, and arms a run to read it', async () => {
    await withOwner(async ({ state, recompute }) => {
      setHealthModelUse(state.storage.kv, true);
      await recompute();
      expect(healthFacts(state)).toEqual([addDays(TODAY, -1), TODAY].map(day => ({ kind: 'health_changed', day, reasons: [] })));
      expect(factsRunArmed(state)).toBe(true);
      // What the next loop run reads: a pointer to get_health for each day, with no reading in it.
      const read = loopInboxPort(inboxStore(state.storage.sql, Date.now)).since(null, 10).facts.filter(fact => fact.kind === 'health');
      expect(read.map(fact => [fact.summary, fact.read_with])).toEqual([addDays(TODAY, -1), TODAY].map(day => [`Health scores changed for ${day}`, 'get_health']));
      for (const leak of LEAKS) expect(dump(state), leak).not.toContain(leak);
    });
  });

  it('lands a later change to a day again, and nothing for a recompute that wrote the same rows', async () => {
    await withOwner(async ({ state, recompute }) => {
      setHealthModelUse(state.storage.kv, true);
      await recompute();
      await recompute();
      expect(healthFacts(state)).toHaveLength(2);
      plane.restingShift = 9;
      await recompute();
      expect(healthFacts(state).slice(2)).toEqual([{ kind: 'health_changed', day: TODAY, reasons: [] }]);
    });
  });

  it('lands nothing while the owner has not let Waldo use their health', async () => {
    await withOwner(async ({ state, recompute }) => {
      await recompute();
      setHealthModelUse(state.storage.kv, false);
      await recompute();
      expect(healthFacts(state)).toEqual([]);
    });
  });
});

// The owner's stated sleep need on the owner object's recompute: read only with the coaching switch on, and every row computed
// on it. Every value is synthetic.
describe('a finished workout on the owner object (WORKOUT_WAKE)', () => {
  const ON = { ...CONFIG, WORKOUT_WAKE: '1' };
  const WORDS = 'The owner just finished a workout.';
  it('notes one workout wake that day, handed on once', async () => {
    await withOwner(async ({ state, pass, finished }) => {
      await finished();
      // Nothing wakes until the recompute this upload asked for has written today's row.
      expect(wakes(state)).toEqual([]);
      vi.setSystemTime(Date.now() + HEALTH_RECOMPUTE_WINDOW_MS);
      await pass();
      expect(wakes(state)).toEqual([{ day: TODAY, reason: 'workout_ended', taken: 0 }]);
      expect(state.storage.kv.get('health_workout_noted_v1')).toBeUndefined();
      // A second workout the same day finds the day's wake already noted.
      await finished();
      vi.setSystemTime(Date.now() + HEALTH_RECOMPUTE_WINDOW_MS);
      await pass();
      expect(wakes(state)).toEqual([{ day: TODAY, reason: 'workout_ended', taken: 0 }]);
      for (const leak of LEAKS) expect(dump(state), leak).not.toContain(leak);
    }, ON);
  });

  it('never calls a workout "just finished" hours later, when the wake could not read the row at the time', async () => {
    await withOwner(async ({ state, pass, finished, recompute }) => {
      plane.consent = false;
      await finished();
      vi.setSystemTime(Date.now() + HEALTH_RECOMPUTE_WINDOW_MS);
      await pass();
      expect(wakes(state)).toEqual([]);
      plane.consent = true;
      vi.setSystemTime(Date.now() + 4 * 60 * 60_000);
      await recompute();
      expect(wakes(state).filter(wake => wake.reason === 'workout_ended')).toEqual([]);
      await pass();
      for (const request of evaluations()) expect(JSON.stringify(request.request)).not.toContain(WORDS);
    }, ON);
  });

  it('wakes nothing with the switch off, and notes the workout with health proposals off', async () => {
    const finishedThenRecomputed = async ({ finished, pass }: { finished(): Promise<void>; pass(): Promise<void> }) => {
      await finished();
      vi.setSystemTime(Date.now() + HEALTH_RECOMPUTE_WINDOW_MS);
      await pass();
    };
    await withOwner(async (o) => {
      await finishedThenRecomputed(o);
      expect([wakes(o.state), triggerEntry(o.state), evaluations()]).toEqual([[], [], []]);
    });
    await withOwner(async (o) => {
      o.state.storage.sql.exec('CREATE TABLE IF NOT EXISTS schedule_preferences (kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL)');
      o.state.storage.sql.exec("INSERT INTO schedule_preferences (kind, enabled) VALUES ('health_proposals', 0)");
      await finishedThenRecomputed(o);
      expect([wakes(o.state), triggerEntry(o.state), evaluations()]).toEqual([[{ day: TODAY, reason: 'workout_ended', taken: 0 }], [], []]);
    }, ON);
  });
});

describe('the stated sleep need on the owner object', () => {
  it('reads no settings with the coaching switch off', async () => {
    await withOwner(async ({ recompute }) => {
      await recompute();
      expect(plane.written.length).toBeGreaterThan(0);
      expect(plane.calls).not.toContain('health_settings_read');
    });
  });

  it('computes on the stated need with it on, and writes nothing when the settings read fails', async () => {
    plane.settings = { sleep_need_minutes: 480, updated_at: '2026-10-01T08:00:00.000Z' };
    await withOwner(async ({ recompute }) => {
      await recompute();
      expect(plane.calls).toContain('health_settings_read');
      const debts = plane.written.map(row => row.sleep_debt as { state?: string; need_basis?: string } | undefined).filter(debt => debt?.state === 'available');
      expect(debts.length).toBeGreaterThan(0);
      for (const debt of debts) expect(debt!.need_basis).toBe('owner_confirmed');
    }, { ...CONFIG, HEALTH_PROVISIONAL_SCORES: '1', HEALTH_COACHING: '1' });
    plane.settings = { error: 'not_linked' }; plane.written = [];
    await withOwner(async ({ recompute }) => {
      await recompute();
      expect(plane.written).toEqual([]);
    }, { ...CONFIG, HEALTH_PROVISIONAL_SCORES: '1', HEALTH_COACHING: '1' });
  });
});
