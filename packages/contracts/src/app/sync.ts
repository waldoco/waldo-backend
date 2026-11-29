import { z } from 'zod';
import { epochMsV1Schema } from './parts';

// App sync (rebuild ruling 8). While the app is open it holds one WebSocket to the backend, which says when something changed
// and which read to repeat; while it is closed the backend sends a silent push asking it to sync. On connect, and on every
// /app/v1/sync/handshake, the backend compares the app's declared contract revisions (x-waldo-app-contract) with its own and
// answers what changed for each contract the app is behind on, instead of silently serving the old shapes. Every synced fact
// carries how old it is. `sync=1` in the app contract header.
export const APP_SYNC_CONTRACT_REVISION = 1;
export const APP_SYNC_SOCKET_PATH = '/app/v1/sync/socket' as const;

// What a sync request asks the app to read again. Each topic names an existing read; the app repeats that read.
// device, location and screen_time ask the phone to send what it holds now (the brain asked for it), rather than to re-read.
export const appSyncTopicV1Schema = z.enum(['chat', 'approvals', 'cards', 'today', 'health', 'form', 'activity', 'knows', 'skills', 'consent', 'settings', 'device', 'location', 'screen_time']);
export type AppSyncTopicV1 = z.infer<typeof appSyncTopicV1Schema>;

// One contract's standing between app and backend. changes lists, for each revision the app is missing, what it added; a
// summary is null where the backend's own record of that revision is lost (the app should treat the shape as unknown).
export const appContractStandingV1Schema = z.strictObject({
  contract: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), app: z.int().min(1), server: z.int().min(1),
  state: z.enum(['current', 'behind', 'ahead', 'unknown_to_server']),
  changes: z.array(z.strictObject({ revision: z.int().min(1), summary: z.string().min(1).max(400).nullable() })).max(64),
});
export const appSyncHandshakeV1Schema = z.strictObject({
  server_time: epochMsV1Schema,
  contracts: z.array(appContractStandingV1Schema).max(64),
  // True when some read the app relies on is served in an older shape for it: the app should prompt an update.
  update_recommended: z.boolean(),
});

// Server → app over the socket.
export const appSyncServerMessageV1Schema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('hello'), handshake: appSyncHandshakeV1Schema }),
  z.strictObject({ type: z.literal('sync'), topics: z.array(appSyncTopicV1Schema).min(1).max(14), at: epochMsV1Schema, seq: z.int().min(1) }),
  z.strictObject({ type: z.literal('pong'), at: epochMsV1Schema }),
]);
// App → server over the socket: a ping keeps NAT alive; ack names the last sync seq the app finished reading.
export const appSyncClientMessageV1Schema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ping') }),
  z.strictObject({ type: z.literal('ack'), seq: z.int().min(1) }),
]);

// A silent push's data (content-available on iOS, a data-only message on Android): no text, only what to read again.
export const appSyncPushDataV1Schema = z.strictObject({ waldo_sync: z.literal(1), topics: z.array(appSyncTopicV1Schema).min(1).max(14), seq: z.int().min(1) });

// How old a synced fact is, beside the fact: when the source last produced it and when the backend received it.
export const appFactAgeV1Schema = z.strictObject({ observed_at: epochMsV1Schema.nullable(), synced_at: epochMsV1Schema, age_ms: z.int().min(0) });
export type AppSyncHandshakeV1 = z.infer<typeof appSyncHandshakeV1Schema>;
export type AppContractStandingV1 = z.infer<typeof appContractStandingV1Schema>;
export type AppSyncServerMessageV1 = z.infer<typeof appSyncServerMessageV1Schema>;
