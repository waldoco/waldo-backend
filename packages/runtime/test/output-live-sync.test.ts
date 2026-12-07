import { APP_SERVED_REVISIONS } from '../../contracts/src/app/contract-history';
import { describe, expect, it, vi } from 'vitest';
import { factAge, liveSync, phoneSyncAnswerFacts, phoneSyncPort, SILENT_PUSH_MIN_INTERVAL_MS, silentSyncPush, type LiveSyncHost, type SilentPushResult } from '../src/output/live-sync';
import { inboxFactInputSchema } from '@waldo/contracts';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const memoryKv = () => { const data = new Map<string, unknown>(); return { get: <V,>(k: string) => data.get(k) as V | undefined, put: (k: string, v: unknown) => { data.set(k, v); }, delete: (k: string) => data.delete(k) }; };
const fakeSocket = (fails = false, seenAt: number | null = T) => {
  const sent: unknown[] = []; let attachment: unknown = seenAt === null ? null : { seenAt };
  return { sent, ws: { send: (m: string) => { if (fails) throw new Error('closed'); sent.push(JSON.parse(m)); }, close: vi.fn(),
    serializeAttachment: (value: unknown) => { attachment = value; }, deserializeAttachment: () => attachment } as unknown as WebSocket };
};
const host = (sockets: WebSocket[], push = vi.fn(async (_topics: readonly string[], _seq: number): Promise<SilentPushResult> => 'sent')) => {
  let now = T;
  const h: Omit<LiveSyncHost, 'accept'> & { accept(ws: WebSocket): void; push: typeof push; at(ms: number): void } = { kv: memoryKv(), accept: vi.fn(), sockets: () => sockets, silentPush: push, now: () => now, push, at: (ms) => { now = ms; } };
  return h;
};

describe('live sync', () => {
  it('an open app gets a sync over its socket and no push', async () => {
    const a = fakeSocket(), h = host([a.ws]);
    expect(await liveSync(h).requestSync(['chat', 'approvals'])).toBe('socket');
    expect(a.sent).toEqual([{ type: 'sync', topics: ['approvals', 'chat'], at: T, seq: 1 }]);
    expect(h.push).not.toHaveBeenCalled();
  });
  it('a closed app gets one silent push; a burst inside the window coalesces into one later push', async () => {
    const h = host([]), sync = liveSync(h);
    expect(await sync.requestSync(['chat'])).toBe('push');
    expect(await sync.requestSync(['form'])).toBe('coalesced');
    expect(await sync.requestSync(['approvals'])).toBe('coalesced');
    expect(sync.pendingDueAt()).toBe(T + SILENT_PUSH_MIN_INTERVAL_MS);
    h.at(T + SILENT_PUSH_MIN_INTERVAL_MS);
    expect(await sync.flush()).toBe('push');
    expect(h.push.mock.calls.map(c => c[0])).toEqual([['chat'], ['approvals', 'form']]);
    expect(sync.pendingDueAt()).toBeNull();
  });
  it('a socket that throws on send counts as closed and the sync falls back to push', async () => {
    const dead = fakeSocket(true), h = host([dead.ws]);
    expect(await liveSync(h).requestSync(['today'])).toBe('push');
  });
  it('a socket with no ping in the live window (a suspended app) still gets the sync, and a silent push goes too; a ping makes it live', async () => {
    const stale = fakeSocket(false, T - 91_000), h = host([stale.ws]), sync = liveSync(h);
    expect(await sync.requestSync(['chat'])).toBe('push');
    expect(stale.sent).toHaveLength(1);
    sync.message(stale.ws, JSON.stringify({ type: 'ping' }));
    expect(await sync.requestSync(['chat'])).toBe('socket');
  });
  it('answers ping with pong and ignores anything malformed', () => {
    const a = fakeSocket(), sync = liveSync(host([a.ws]));
    sync.message(a.ws, JSON.stringify({ type: 'ping' }));
    sync.message(a.ws, 'not json');
    sync.message(a.ws, JSON.stringify({ type: 'eval', code: '1' }));
    sync.message(a.ws, 'x'.repeat(2000));
    expect(a.sent).toEqual([{ type: 'pong', at: T }]);
  });
  it('connect accepts the socket with the hibernation host and says hello with the version handshake', async () => {
    const h = host([]);
    h.accept = vi.fn((ws: WebSocket) => ws.accept());
    const response = liveSync(h).connect('health=5,chat=7');
    expect(response.status).toBe(101);
    expect(h.accept).toHaveBeenCalledTimes(1);
    const client = response.webSocket!;
    const hello = new Promise<string>(resolve => client.addEventListener('message', event => resolve(String(event.data))));
    client.accept();
    const message = JSON.parse(await hello);
    expect(message.type).toBe('hello');
    expect(message.handshake.contracts.find((c: { contract: string }) => c.contract === 'health')).toMatchObject({ state: 'behind', app: 5, server: APP_SERVED_REVISIONS['health'] });
  });
  it('fact age counts from when the source observed it, else from the sync', () => {
    expect(factAge(T - 60_000, T - 1_000, T)).toEqual({ observed_at: T - 60_000, synced_at: T - 1_000, age_ms: 60_000 });
    expect(factAge(null, T - 1_000, T).age_ms).toBe(1_000);
  });
});

describe('silent push through Expo', () => {
  const device = (n: number) => ({ installation_id: `0000000${n}-0000-4000-8000-000000000000`, device_epoch: 1, token: `ExponentPushToken[${n}]` });
  const deps = (tickets: unknown[], devices = [device(1), device(2)]) => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => new Response(JSON.stringify({ data: tickets })));
    return { accessToken: 'synthetic', kv: memoryKv(), targets: async () => devices, retire: vi.fn(async () => undefined), send: send as unknown as typeof fetch, sendMock: send, log: vi.fn() };
  };
  it('sends content-available data with no text, and retires a dead token', async () => {
    const d = deps([{ status: 'ok', id: 'a' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }]);
    expect(await silentSyncPush(d)(['chat'], 3)).toBe('partial');
    const body = JSON.parse(String(d.sendMock.mock.calls[0]![1]!.body));
    expect(body[0]).toEqual({ to: 'ExponentPushToken[1]', data: { waldo_sync: 1, topics: ['chat'], seq: 3 }, _contentAvailable: true, priority: 'normal' });
    expect(body[0]).not.toHaveProperty('body');
    expect(d.retire).toHaveBeenCalledWith(device(2));
  });
  it('keeps no daily maximum (the coalescing interval paces it), and without a token or devices sends nothing', async () => {
    const d = deps([{ status: 'ok' }, { status: 'ok' }]);
    d.kv.put('live_sync_push_day_v1', { day: '2026-11-29', sent: 48 });
    expect(await silentSyncPush(d)(['chat'], 1)).toBe('sent');
    // Apple asks for no more than two or three background pushes an hour.
    expect(SILENT_PUSH_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(20 * 60_000);
    expect(await silentSyncPush({ ...deps([]), accessToken: undefined })(['chat'], 1)).toBe('not_configured');
    expect(await silentSyncPush(deps([], []))(['chat'], 1)).toBe('no_devices');
  });
});

describe('Waldo asks the phone for fresh data', () => {
  const DAY = 24 * 60 * 60_000;
  it('an ask that went is kept under its sync seq; an upload echoing that seq, or a later one that carried the topic, answers it once', async () => {
    const h = host([]), sync = liveSync(h), kv = memoryKv();
    const port = phoneSyncPort(sync, kv, h.now);
    expect(await port.request(['phone_calendar', 'contacts'])).toEqual({ route: 'push', request_id: 'sync-1' });
    expect(await port.request(['phone_calendar'])).toEqual({ route: 'coalesced', request_id: 'sync-2' });
    h.at(T + SILENT_PUSH_MIN_INTERVAL_MS);
    expect(await sync.flush()).toBe('push');
    expect(h.push.mock.calls.at(-1)).toEqual([['phone_calendar'], 2]);
    expect(port.answered('phone_calendar', 2)).toEqual([{ request_id: 'sync-1', topic: 'phone_calendar' }, { request_id: 'sync-2', topic: 'phone_calendar' }]);
    expect(port.answered('phone_calendar', 2)).toEqual([]);
    expect(port.answered('contacts', 1)).toEqual([{ request_id: 'sync-1', topic: 'contacts' }]);
    expect(port.answered('contacts', 1)).toEqual([]);
  });
  it('an echo older than the ask, a topic never asked, a topic that asks for no upload, or a bad seq answers nothing', async () => {
    const a = fakeSocket(), h = host([a.ws]), sync = liveSync(h), port = phoneSyncPort(sync, memoryKv(), h.now);
    expect(await sync.requestSync(['chat'])).toBe('socket');
    expect(await port.request(['location', 'chat'])).toEqual({ route: 'socket', request_id: 'sync-2' });
    expect(a.sent.at(-1)).toMatchObject({ type: 'sync', topics: ['chat', 'location'], seq: 2 });
    expect(port.answered('location', 1)).toEqual([]);
    expect(port.answered('screen_time', 2)).toEqual([]);
    expect(port.answered('chat', 2)).toEqual([]);
    for (const seq of [0, -1, 1.5, Number.NaN]) expect(port.answered('location', seq)).toEqual([]);
    expect(port.answered('location', 7)).toEqual([{ request_id: 'sync-2', topic: 'location' }]);
  });
  it('nothing is kept when nothing went (no device), or past the hourly limit, so no answer is waited on', async () => {
    const h = host([], vi.fn(async (): Promise<SilentPushResult> => 'no_devices')), port = phoneSyncPort(liveSync(h), memoryKv(), h.now);
    expect(await port.request(['health_ingest'])).toEqual({ route: 'none', request_id: null });
    expect(port.answered('health_ingest', 99)).toEqual([]);
  });
  it('an ask unanswered for a week is let go', async () => {
    const h = host([]), port = phoneSyncPort(liveSync(h), memoryKv(), h.now);
    await port.request(['device']);
    h.at(T + 7 * DAY + 1);
    expect(port.answered('device', 1)).toEqual([]);
  });
  it('each answer is one device fact naming the ask, once per ask and topic', () => {
    const facts = phoneSyncAnswerFacts([{ request_id: 'sync-4', topic: 'contacts' }, { request_id: 'sync-4', topic: 'phone_calendar' }], T);
    for (const fact of facts) expect(inboxFactInputSchema.safeParse(fact).success).toBe(true);
    expect(facts.map(fact => [fact.dedupe_key, fact.body])).toEqual([
      ['phone_sync:sync-4:contacts', { kind: 'device', device_id: 'phone', event: 'phone_sync_answered', sync: { request_id: 'sync-4', topic: 'contacts' } }],
      ['phone_sync:sync-4:phone_calendar', { kind: 'device', device_id: 'phone', event: 'phone_sync_answered', sync: { request_id: 'sync-4', topic: 'phone_calendar' } }],
    ]);
  });
});
