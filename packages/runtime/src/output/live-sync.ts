import { appSyncHandshake } from '../../../contracts/src/app/contract-history';
import type { InboxFactInput } from '@waldo/contracts';
import { appSyncClientMessageV1Schema, appSyncPushDataV1Schema, PHONE_PULL_TOPICS, type AppSyncServerMessageV1, type AppSyncTopicV1, type PhonePullTopicV1 } from '../../../contracts/src/app/sync';
import { readTargets, unregistered, type PushTarget } from '../channels/expo-push';
import { withRequestTimeout } from '../identity/request-timeout';

// App sync (ruling 8): one hibernatable WebSocket per open app, and a silent push when no socket is open, both saying only which
// reads to repeat, never content. The owner object (OwnerDO) is the host: it accepts sockets with the hibernation API so an idle
// socket costs nothing, and its webSocketMessage/webSocketClose delegate here. The app route authenticates the session before
// forwarding the upgrade; nothing here authenticates.
export const LIVE_SYNC_TAG = 'app-sync';
const SEQ_KEY = 'live_sync_seq_v1';
const PENDING_KEY = 'live_sync_pending_v1';
const LAST_PUSH_KEY = 'live_sync_last_push_v1';
// Apple asks for no more than two or three background pushes an hour and throttles more: one per this window, the topics in
// between coalesced into the next, so nothing is dropped and no daily count is needed.
export const SILENT_PUSH_MIN_INTERVAL_MS = 20 * 60_000;
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): unknown }>;
export type LiveSyncHost = Readonly<{
  kv: Kv;
  // ctx.acceptWebSocket(ws, [LIVE_SYNC_TAG]) and ctx.getWebSockets(LIVE_SYNC_TAG).
  accept(ws: WebSocket): void;
  sockets(): readonly WebSocket[];
  silentPush(topics: readonly AppSyncTopicV1[], seq: number): Promise<SilentPushResult>;
  now(): number;
}>;
export type SyncRoute = 'socket' | 'push' | 'coalesced' | 'none';
// A suspended iOS app can leave its TCP connection open, so a send that succeeds proves nothing. A socket counts as live only
// if the app pinged (or connected) within this window; the app pings every 30 s while in the foreground.
export const SOCKET_LIVE_MS = 90_000;
type Seen = Readonly<{ seenAt: number }>;
const seen = (ws: WebSocket, at: number) => { try { ws.serializeAttachment({ seenAt: at } satisfies Seen); } catch { /* closed */ } };
const seenAt = (ws: WebSocket): number => { try { return (ws.deserializeAttachment() as Seen | null)?.seenAt ?? 0; } catch { return 0; } };

const send = (ws: WebSocket, message: AppSyncServerMessageV1): boolean => {
  try { ws.send(JSON.stringify(message)); return true; } catch { return false; }
};

export const liveSync = (host: LiveSyncHost) => {
  const nextSeq = () => { const seq = (host.kv.get<number>(SEQ_KEY) ?? 0) + 1; host.kv.put(SEQ_KEY, seq); return seq; };
  const pending = () => host.kv.get<Readonly<{ topics: AppSyncTopicV1[]; seq: number }>>(PENDING_KEY);
  const pushNow = async (topics: readonly AppSyncTopicV1[], seq: number): Promise<SyncRoute> => {
    const last = host.kv.get<number>(LAST_PUSH_KEY);
    if (last !== undefined && host.now() - last < SILENT_PUSH_MIN_INTERVAL_MS) {
      host.kv.put(PENDING_KEY, { topics: [...topics], seq });
      return 'coalesced';
    }
    host.kv.put(LAST_PUSH_KEY, host.now());
    host.kv.delete(PENDING_KEY);
    const result = await host.silentPush(topics, seq);
    return result === 'sent' || result === 'partial' ? 'push' : 'none';
  };
  // Something the app shows changed, or the brain asked the phone for data. Sent over every open socket; unless one of them is
  // live, a silent push too (rate-limited, coalesced). seq is the sync's number, which an upload in answer echoes; a coalesced
  // push goes later under the newest seq it carries, so an echo of seq answers every ask at or before it.
  const sendSync = async (topics: readonly AppSyncTopicV1[]): Promise<Readonly<{ route: SyncRoute; seq: number | null }>> => {
    if (!topics.length) return { route: 'none', seq: null };
    const waiting = pending();
    const merged = [...new Set([...(waiting?.topics ?? []), ...topics])].sort() as AppSyncTopicV1[];
    const seq = nextSeq();
    const live = host.sockets().filter(ws => send(ws, { type: 'sync', topics: merged, at: host.now(), seq }) && host.now() - seenAt(ws) <= SOCKET_LIVE_MS).length;
    if (live) { host.kv.delete(PENDING_KEY); return { route: 'socket', seq }; }
    return { route: await pushNow(merged, seq), seq };
  };
  return {
    // The upgrade, already authenticated by the app route. The hello carries the version handshake for the app's header.
    connect(contractHeader: string | null): Response {
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      host.accept(server);
      seen(server, host.now());
      send(server, { type: 'hello', handshake: appSyncHandshake(contractHeader, host.now()) });
      return new Response(null, { status: 101, webSocket: client });
    },
    // OwnerDO.webSocketMessage delegates here. Unknown or malformed messages are ignored; the socket stays.
    message(ws: WebSocket, raw: string | ArrayBuffer): void {
      if (typeof raw !== 'string' || raw.length > 1024) return;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return; }
      const message = appSyncClientMessageV1Schema.safeParse(parsed);
      if (!message.success) return;
      seen(ws, host.now());
      if (message.data.type === 'ping') send(ws, { type: 'pong', at: host.now() });
    },
    // OwnerDO.webSocketClose delegates here.
    close(ws: WebSocket, code: number): void { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed'); } catch { /* already closed */ } },
    sendSync,
    async requestSync(topics: readonly AppSyncTopicV1[]): Promise<SyncRoute> { return (await sendSync(topics)).route; },
    // When a coalesced push may go: the owner object arms its alarm for this and calls flush then.
    pendingDueAt(): number | null {
      const last = host.kv.get<number>(LAST_PUSH_KEY);
      return pending() ? (last ?? 0) + SILENT_PUSH_MIN_INTERVAL_MS : null;
    },
    async flush(): Promise<SyncRoute> {
      const waiting = pending();
      return waiting ? pushNow(waiting.topics, waiting.seq) : 'none';
    },
  };
};

export type SilentPushResult = 'sent' | 'partial' | 'not_configured' | 'no_devices' | 'failed';
export type SilentPushDeps = Readonly<{
  accessToken: string | undefined;
  kv: Kv;
  targets(): Promise<unknown>;
  retire(target: Pick<PushTarget, 'installation_id' | 'device_epoch'>): Promise<unknown>;
  send: typeof fetch;
  log(code: string, count: number): void;
}>;

// A silent push through Expo: content-available on iOS (wakes the app's background task), data-only on Android, no title, body
// or sound. It holds no owner content, so quiet hours do not apply; the coalescing interval above paces it. A token
// Expo says is dead retires its registration, fenced on its epoch.
export const silentSyncPush = (deps: SilentPushDeps) => async (topics: readonly AppSyncTopicV1[], seq: number): Promise<SilentPushResult> => {
  if (!deps.accessToken) { deps.log('silent_not_configured', 0); return 'not_configured'; }
  const data = appSyncPushDataV1Schema.parse({ waldo_sync: 1, topics: [...topics], seq });
  let devices: readonly PushTarget[];
  try { devices = readTargets(await deps.targets()); } catch { deps.log('silent_targets_unavailable', 0); return 'failed'; }
  if (!devices.length) return 'no_devices';
  let tickets: unknown;
  try {
    const response = await withRequestTimeout(signal => deps.send(EXPO_PUSH_URL, { method: 'POST', signal,
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${deps.accessToken}` },
      body: JSON.stringify(devices.map(device => ({ to: device.token, data, _contentAvailable: true, priority: 'normal' }))) }));
    if (!response.ok) { deps.log('silent_refused', 0); return 'failed'; }
    tickets = ((await withRequestTimeout(() => response.json())) as { data?: unknown }).data;
  } catch { deps.log('silent_send_failed', 0); return 'failed'; }
  if (!Array.isArray(tickets) || tickets.length !== devices.length) { deps.log('silent_receipt_unreadable', 0); return 'failed'; }
  const accepted = tickets.filter(ticket => (ticket as { status?: unknown } | null)?.status === 'ok').length;
  const gone = devices.filter((_device, index) => unregistered(tickets[index as number]));
  if (gone.length) {
    const failed = (await Promise.allSettled(gone.map(device => deps.retire(device)))).filter(outcome => outcome.status === 'rejected').length;
    deps.log(failed ? 'silent_retire_failed' : 'silent_retired', failed || gone.length);
  }
  // A clean send is the common case: only a partial send is logged.
  if (accepted !== devices.length) deps.log('silent_partial', accepted);
  return accepted === devices.length ? 'sent' : accepted ? 'partial' : 'failed';
};

// How old a synced fact is, for the app beside the fact and for the run beside the event.
export const factAge = (observedAt: number | null, syncedAt: number, now: number) =>
  ({ observed_at: observedAt, synced_at: syncedAt, age_ms: Math.max(0, now - (observedAt ?? syncedAt)) });

// The model's "ask the phone to sync" tool goes through this port: at most PHONE_SYNC_PER_HOUR asks an hour, each a live-sync
// request (socket when the app is open, else the coalesced silent push). Each ask that went is kept, under its sync seq, with
// the pull topics it asked for, until uploads echoing that seq or a later one answer each topic, or a week passes.
export const PHONE_SYNC_PER_HOUR = 6;
const ASKS_KEY = 'live_sync_model_asks_v1';
const REQUESTS_KEY = 'live_sync_model_requests_v1';
const REQUEST_KEPT_MS = 7 * 86_400_000;
type OpenRequest = Readonly<{ seq: number; at: number; open: readonly PhonePullTopicV1[] }>;
export type PhoneSyncRoute = SyncRoute | 'rate_limited';
export type PhoneSyncAsk = Readonly<{ route: PhoneSyncRoute; request_id: string | null }>;
export type PhoneSyncAnswer = Readonly<{ request_id: string; topic: PhonePullTopicV1 }>;
const pullTopic = (topic: string): topic is PhonePullTopicV1 => (PHONE_PULL_TOPICS as readonly string[]).includes(topic);
const requestId = (seq: number) => `sync-${seq}`;
export const phoneSyncPort = (sync: Readonly<{ sendSync(topics: readonly AppSyncTopicV1[]): Promise<Readonly<{ route: SyncRoute; seq: number | null }>> }>, kv: Kv, now: () => number) => {
  const kept = () => (kv.get<OpenRequest[]>(REQUESTS_KEY) ?? []).filter(request => now() - request.at < REQUEST_KEPT_MS && request.open.length > 0);
  return {
    async request(topics: readonly AppSyncTopicV1[]): Promise<PhoneSyncAsk> {
      const recent = (kv.get<number[]>(ASKS_KEY) ?? []).filter(at => now() - at < 3_600_000);
      if (recent.length >= PHONE_SYNC_PER_HOUR) return { route: 'rate_limited', request_id: null };
      kv.put(ASKS_KEY, [...recent, now()]);
      const { route, seq } = await sync.sendSync(topics);
      if (route === 'none' || seq === null) return { route, request_id: null };
      const open = [...new Set(topics.filter(pullTopic))];
      if (open.length) kv.put(REQUESTS_KEY, [...kept(), { seq, at: now(), open }]);
      return { route, request_id: requestId(seq) };
    },
    // An upload of `topic` that echoed `seq` landed: every kept ask at or before that seq still waiting on the topic is answered.
    answered(topic: string, seq: number): readonly PhoneSyncAnswer[] {
      if (!pullTopic(topic) || !Number.isSafeInteger(seq) || seq < 1) return [];
      const requests = kept(), answers: PhoneSyncAnswer[] = [];
      const next = requests.map(request => {
        if (request.seq > seq || !request.open.includes(topic)) return request;
        answers.push({ request_id: requestId(request.seq), topic });
        return { ...request, open: request.open.filter(open => open !== topic) };
      });
      kv.put(REQUESTS_KEY, next.filter(request => request.open.length > 0));
      return answers;
    },
  };
};

// One device fact per answered ask and topic; the run reads what landed with that topic's own tool.
export const phoneSyncAnswerFacts = (answers: readonly PhoneSyncAnswer[], at: number): InboxFactInput[] => answers.map(answer => ({
  dedupe_key: `phone_sync:${answer.request_id}:${answer.topic}`, occurred_at: at,
  body: { kind: 'device', device_id: 'phone', event: 'phone_sync_answered', sync: { request_id: answer.request_id, topic: answer.topic } },
}));
