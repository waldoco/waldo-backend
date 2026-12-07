import { z } from 'zod';
import { epochMsV1Schema } from './parts';

// App sync (rebuild ruling 8). While the app is open it holds one WebSocket to the backend, which says when something changed
// and which read to repeat; while it is closed the backend sends a silent push asking it to sync. On connect, and on every
// /app/v1/sync/handshake, the backend compares the app's declared contract revisions (x-waldo-app-contract) with its own and
// answers what changed for each contract the app is behind on, instead of silently serving the old shapes. Every synced fact
// carries how old it is. `sync=1` in the app contract header.
// Revision 2: the pull topics health_ingest, phone_calendar and contacts, and the answer header (docs/app/ON_DEMAND_SYNC.md).
export const APP_SYNC_CONTRACT_REVISION = 2;
export const APP_SYNC_SOCKET_PATH = '/app/v1/sync/socket' as const;

// What a sync request asks the app to read again. Each topic names an existing read; the app repeats that read.
// The pull topics (PHONE_PULL_TOPICS) instead ask the phone to read what it holds now and upload it, because the brain asked:
// device (POST /app/v1/device-context/place), location (POST /app/v1/phone-context/location), screen_time
// (POST /app/v1/screen-time/days), health_ingest (an ingest pass over the kinds the owner consented to, POST /app/v1/health/ingest),
// phone_calendar (a snapshot, POST /app/v1/device/calendar) and contacts (POST /app/v1/phone-context/contacts). `health` stays
// the re-read of what the app shows; it never asks for an upload, so an upload's own refresh cannot ask for another upload.
export const appSyncTopicV1Schema = z.enum(['chat', 'approvals', 'cards', 'today', 'health', 'form', 'activity', 'knows', 'skills', 'consent', 'settings', 'device', 'location', 'screen_time',
  'health_ingest', 'phone_calendar', 'contacts']);
export type AppSyncTopicV1 = z.infer<typeof appSyncTopicV1Schema>;
export const PHONE_PULL_TOPICS = ['contacts', 'device', 'health_ingest', 'location', 'phone_calendar', 'screen_time'] as const satisfies readonly AppSyncTopicV1[];
export type PhonePullTopicV1 = (typeof PHONE_PULL_TOPICS)[number];
// An upload made in answer to a sync carries that sync's seq in this header, so the backend can tell the brain which of its
// asks the upload answers. An upload the app makes on its own sends no header.
export const APP_SYNC_ANSWER_HEADER = 'x-waldo-sync-seq' as const;
const topics = z.array(appSyncTopicV1Schema).min(1).max(appSyncTopicV1Schema.options.length);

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
  z.strictObject({ type: z.literal('sync'), topics, at: epochMsV1Schema, seq: z.int().min(1) }),
  z.strictObject({ type: z.literal('pong'), at: epochMsV1Schema }),
]);
// App → server over the socket: a ping keeps NAT alive; ack names the last sync seq the app finished reading.
export const appSyncClientMessageV1Schema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ping') }),
  z.strictObject({ type: z.literal('ack'), seq: z.int().min(1) }),
]);

// A silent push's data (content-available on iOS, a data-only message on Android): no text, only what to read again.
export const appSyncPushDataV1Schema = z.strictObject({ waldo_sync: z.literal(1), topics, seq: z.int().min(1) });

// How old a synced fact is, beside the fact: when the source last produced it and when the backend received it.
export const appFactAgeV1Schema = z.strictObject({ observed_at: epochMsV1Schema.nullable(), synced_at: epochMsV1Schema, age_ms: z.int().min(0) });
export type AppSyncHandshakeV1 = z.infer<typeof appSyncHandshakeV1Schema>;
export type AppContractStandingV1 = z.infer<typeof appContractStandingV1Schema>;
export type AppSyncServerMessageV1 = z.infer<typeof appSyncServerMessageV1Schema>;
