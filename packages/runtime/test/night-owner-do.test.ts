import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { APP_DEVICE_FOCUS_PATH, appDeviceFocusResultV1Schema } from '../../contracts/src/app/core';
import { appSubjectFor } from '../src/channels/app-api';
import { PUSHES } from '../src/channels/expo-push';
import { traceBook } from '../src/channels/harness';
import { FOCUS_KEY } from '../src/channels/night';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { INTERVENTION_REVIEW_ID } from '../src/channels/interventions';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';

// NIGHT_RULE through the real owner object: the phone's focus route, and night taking the place of the owner's day (Brief to
// Close) for an unasked message, here an event push, which is never urgent. The model's urgent sends are the triage turn's
// (update-sweep.test.ts); the book's rule is night.test.ts. The owner's day here is the default Brief 08:00 to Close 21:30, UTC.
const EXPO_TOKEN = 'ExponentPushToken[synthetic-fixture-token]';
const INSTALLATION = '0f1e2d3c-4b5a-4968-8776-655443322110';
const OWNER_ID = '4c5d6e7f-8091-4a2b-8c3d-4e5f6a7b8c9d';
const SESSION = 'b'.repeat(64);
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const asked = vi.hoisted(() => ({ requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway: LLMGatewayAdapter = { async complete(request) {
    asked.requests.push(JSON.stringify(request.request));
    return { ok: true, data: { model: request.request.model, text: 'SKIP', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const NOON = Date.UTC(2026, 10, 9, 12, 0);
const LATE = Date.UTC(2026, 10, 9, 23, 0);
// The health plane's answer about the owner's usual sleep: a yes, a no, or null with too few nights.
const wire = { pushes: [] as string[], night: null as boolean | null, nightReads: [] as unknown[] };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  wire.pushes = []; wire.night = null; wire.nightReads = []; asked.requests = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'health_night_read') { wire.nightReads.push(JSON.parse(String(asked.p_payload))); return Response.json({ night: wire.night }); }
    if (fn === 'app_push_targets') return Response.json([{ installation_id: INSTALLATION, device_epoch: 4, token: EXPO_TOKEN }]);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_log_recent') return Response.json([]);
    if (url === 'https://exp.host/--/api/v2/push/send') {
      for (const message of JSON.parse(String(init?.body)) as { body: string }[]) wire.pushes.push(message.body);
      return Response.json({ data: [{ status: 'ok', id: 'ticket-1' }] });
    }
    return Response.json(true);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

type Owner = Readonly<{ setup(channel: string): { ready: Promise<unknown> }; fetch(request: Request): Promise<Response>; alarm(): Promise<void> }>;
const settle = () => new Promise(resolve => setTimeout(resolve, 50));
const withOwner = (name: string, run: (owner: Owner, state: DurableObjectState) => Promise<void>, extra: Readonly<Record<string, string>> = { NIGHT_RULE: '1' }) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    try {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name);
      state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC');
      state.storage.kv.put('timezone_confirmed', true);
      await state.storage.put('origin', 'https://fixture.invalid');
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined,
        EXPO_ACCESS_TOKEN: 'synthetic-expo-access', OWNER_SURFACE_DEFAULT: '1', EVENT_PUSH: '1', PROACTIVE_GATE: '1', ...extra }) as unknown as Owner;
      await owner.setup('app').ready;
      await run(owner, state);
    } finally { await state.storage.deleteAlarm(); }
  });
const focus = async (owner: Owner, name: string, body: unknown, method = 'POST') => {
  const response = await owner.fetch(new Request(`https://telegram-owner${APP_DEVICE_FOCUS_PATH}`, {
    method, headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': SESSION, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }));
  return { status: response.status, body: await response.json().catch(() => null) as unknown };
};
const event = (owner: Owner, id: string) => owner.fetch(new Request('https://telegram-owner/event', { method: 'POST', body: JSON.stringify({ subject: 'fixture', kind: 'incident', title: 'Deploy finished' }), headers: {
  'x-waldo-origin': 'https://waldo.fixture.invalid', 'x-waldo-event-source': 'uptime', 'x-waldo-event-notify': '1', 'x-waldo-event-delivery': `id:${id}`, 'x-waldo-event-digest': 'a'.repeat(64),
} }));
const pushCodes = (logs: { mock: { calls: unknown[][] } }) => logs.mock.calls.flatMap(([raw]) => {
  try { const line = JSON.parse(String(raw)) as { hop?: string; code?: string }; return line.hop === 'app_push' && line.code ? [line.code] : []; } catch { return []; }
});
const storedText = (state: DurableObjectState) => {
  const kv = [...state.storage.kv.list()].map(([key, value]) => `${key} ${JSON.stringify(value)}`);
  const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray().map(row => row.name);
  return [...kv, ...tables.flatMap(table => state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray().map(row => JSON.stringify(row)))].join('\n');
};
// An event push under the night rule: whether it went, and the push's own log code.
const pushAt = async (name: string, at: number, before: (owner: Owner) => Promise<void> = async () => undefined) => {
  vi.setSystemTime(at);
  wire.pushes = []; wire.nightReads = [];
  const logs = vi.spyOn(console, 'log');
  try {
    let result: Readonly<{ pushed: number; codes: string[] }> = { pushed: 0, codes: [] };
    await withOwner(name, async (owner) => {
      await vi.waitFor(() => expect(wire.nightReads.length).toBeGreaterThan(0));
      await settle();
      await before(owner);
      expect((await event(owner, `${name}-ev`)).status).toBe(200);
      await settle();
      result = { pushed: wire.pushes.filter(body => body === PUSHES.event.body).length, codes: pushCodes(logs) };
    });
    return result;
  } finally { logs.mockRestore(); }
};

describe('the phone\'s focus route', () => {
  it('golden: a timely report is taken and answered with the focus in force; the row keeps the state and the next turn of the day only', async () => {
    await withOwner('night-focus-golden', async (owner, state) => {
      const at = new Date(NOON - 60_000).toISOString();
      const answer = await focus(owner, 'night-focus-golden', { state: 'sleeping', at });
      expect(answer).toEqual({ status: 200, body: { state: 'sleeping', changed: true } });
      expect(appDeviceFocusResultV1Schema.safeParse(answer.body).success).toBe(true);
      // A sleep focus holds until the owner's next Brief, even when it starts inside their day.
      expect(state.storage.kv.get(FOCUS_KEY)).toEqual({ state: 'sleeping', until: Date.UTC(2026, 10, 10, 8, 0) });
      expect(await focus(owner, 'night-focus-golden', { state: 'sleeping', at })).toEqual({ status: 200, body: { state: 'sleeping', changed: false } });
      expect(await focus(owner, 'night-focus-golden', { state: 'off', at: new Date(NOON).toISOString() })).toEqual({ status: 200, body: { state: 'off', changed: true } });
      // Off or another focus holds until the next turn of the day: here the Close.
      expect(state.storage.kv.get(FOCUS_KEY)).toEqual({ state: 'off', until: Date.UTC(2026, 10, 9, 21, 30) });
    });
  });

  it('refuses what the contract does not allow, and a report from ahead of the clock; a GET is not the route', async () => {
    await withOwner('night-focus-invalid', async (owner, state) => {
      const at = new Date(NOON).toISOString();
      for (const body of [{ state: 'asleep', at }, { state: 'off' }, { state: 'off', at, until: at }, { state: 'off', at: 'tonight' }, 'not json', { state: 'sleeping', at: new Date(NOON + 3_600_000).toISOString() }])
        expect((await focus(owner, 'night-focus-invalid', body)).status, JSON.stringify(body)).toBe(400);
      expect((await focus(owner, 'night-focus-invalid', null, 'GET')).status).toBe(405);
      expect(state.storage.kv.get(FOCUS_KEY)).toBeUndefined();
    });
  });

  it('with NIGHT_RULE off the route is not there, nothing is stored and the health plane is not asked', async () => {
    await withOwner('night-focus-off', async (owner, state) => {
      expect((await focus(owner, 'night-focus-off', { state: 'sleeping', at: new Date(NOON).toISOString() })).status).not.toBe(200);
      await settle();
      expect(state.storage.kv.get(FOCUS_KEY)).toBeUndefined();
      expect(wire.nightReads).toEqual([]);
    }, { NIGHT_RULE: '0' });
  });
});

describe('an unasked message under the night rule', () => {
  const sleeping = (name: string) => async (owner: Owner) => {
    expect((await focus(owner, name, { state: 'sleeping', at: new Date(Date.now()).toISOString() })).status).toBe(200);
  };
  const up = (name: string) => async (owner: Owner) => {
    expect((await focus(owner, name, { state: 'off', at: new Date(Date.now()).toISOString() })).status).toBe(200);
  };

  it('night by the phone\'s sleep focus holds a push that is not urgent, even inside the owner\'s day', async () => {
    expect(await pushAt('night-held-focus', NOON, sleeping('night-held-focus'))).toEqual({ pushed: 0, codes: ['held_closed'] });
  });

  it('a sleep focus turned on before the Close still holds after it, though the usual night has not begun', async () => {
    wire.night = false;
    const result = await pushAt('night-early-bed', Date.UTC(2026, 10, 9, 21, 0), async (owner) => {
      await sleeping('night-early-bed')(owner);
      vi.setSystemTime(Date.UTC(2026, 10, 9, 21, 45));
    });
    expect(result).toEqual({ pushed: 0, codes: ['held_closed'] });
  });

  it('night by the owner\'s usual sleep holds it too, with no focus report', async () => {
    wire.night = true;
    expect(await pushAt('night-held-pattern', LATE)).toEqual({ pushed: 0, codes: ['held_closed'] });
  });

  it('focus off in the daytime: the push goes as normal', async () => {
    wire.night = true;
    expect(await pushAt('night-day-off', NOON, up('night-day-off'))).toEqual({ pushed: 1, codes: ['sent'] });
  });

  it('night known and not night after the Close: night replaces the owner\'s day, so the push goes', async () => {
    wire.night = false;
    expect(await pushAt('night-late-awake', LATE)).toEqual({ pushed: 1, codes: ['sent'] });
  });

  it('no signal (no focus, too few nights): the owner\'s day holds as before', async () => {
    expect(await pushAt('night-none-day', NOON)).toEqual({ pushed: 1, codes: ['sent'] });
    expect(await pushAt('night-none-late', LATE)).toEqual({ pushed: 0, codes: ['held_closed'] });
  });

  it('with NIGHT_RULE off a sleep pattern changes nothing', async () => {
    wire.night = true;
    vi.setSystemTime(NOON);
    await withOwner('night-switch-off', async (owner) => {
      expect((await event(owner, 'night-switch-off-ev')).status).toBe(200);
      await vi.waitFor(() => expect(wire.pushes).toHaveLength(1));
      expect(wire.nightReads).toEqual([]);
    }, { NIGHT_RULE: '0' });
  });
});

describe('no sleep time or number is kept', () => {
  it('after a focus report, a sleep read and a held push, no stored row or log line carries the report\'s time, and the read asks only the zone', async () => {
    wire.night = true;
    vi.setSystemTime(LATE);
    const reported = new Date(LATE - 120_000);
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info')];
    try {
      await withOwner('night-no-numbers', async (owner, state) => {
        await vi.waitFor(() => expect(wire.nightReads.length).toBeGreaterThan(0));
        expect((await focus(owner, 'night-no-numbers', { state: 'sleeping', at: reported.toISOString() })).status).toBe(200);
        expect((await event(owner, 'night-no-numbers-ev')).status).toBe(200);
        await settle();
        const kept = storedText(state);
        for (const shown of [reported.toISOString(), String(reported.getTime()), 'sleeping","at']) expect(kept).not.toContain(shown);
        expect(state.storage.kv.get(FOCUS_KEY)).toEqual({ state: 'sleeping', until: Date.UTC(2026, 10, 10, 8, 0) });
        const logged = logs.flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' '))).join('\n');
        for (const shown of [reported.toISOString(), String(reported.getTime()), 'sleeping', 'night_read']) expect(logged).not.toContain(shown);
        expect(wire.nightReads).toEqual([{ timezone: 'UTC' }]);
      });
    } finally { for (const spy of logs) spy.mockRestore(); }
  });
});

describe('the wake reads the night', () => {
  const WAKE = { NIGHT_RULE: '1', PROACTIVE_INTERVENTIONS: '1', GENERAL_WAKE: '1' };
  // The look's tick, due now, run through the owner's alarm as the scheduler fires it.
  const tick = async (state: DurableObjectState, owner: Owner) => {
    state.storage.sql.exec('DELETE FROM schedule');
    await new Scheduler(state.storage.sql, state.storage, productionDeps())
      .schedule({ id: INTERVENTION_REVIEW_ID, kind: 'patrol', payloadRefs: { id: INTERVENTION_REVIEW_ID }, occurrenceAt: Date.now() - 1000, dueAt: Date.now() - 1000, recurrence: null });
    state.storage.kv.put('owner_alarm_last_v1', 1);
    await owner.alarm();
    await state.storage.deleteAlarm();
  };
  const wakeAsked = () => asked.requests.find(request => request.includes('Waldo\'s own wake')) ?? '';

  it('a wake on a fresh owner object waits for the sleep read and is told it is night, with what may go and what waits', async () => {
    wire.night = true;
    await withOwner('night-wake-pattern', async (owner, state) => {
      await tick(state, owner);
      expect(wakeAsked()).toContain('It is night for the owner now');
      expect(wakeAsked()).toContain('open_loop');
    }, WAKE);
  });

  it('with no signal the wake is told the owner\'s day holds; in the day it reads no night line', async () => {
    await withOwner('night-wake-none', async (owner, state) => {
      await tick(state, owner);
      expect(wakeAsked()).toContain('cannot tell yet whether it is night');
    }, WAKE);
    asked.requests = [];
    wire.night = false;
    await withOwner('night-wake-day', async (owner, state) => {
      await tick(state, owner);
      expect(wakeAsked()).not.toBe('');
      expect(wakeAsked()).not.toContain('night for the owner');
    }, WAKE);
  });
});
