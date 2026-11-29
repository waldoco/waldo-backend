import { z } from 'zod';
import { HEALTH_INGEST_MAX_CHANGES_V1, healthChangeRejectionV1Schema, healthRequestIdV1Schema, healthSignalV1Schema, healthSourceV1Schema, healthTimezoneV1Schema } from './health-ingest';

// The onboarding health history upload (owner ruling 29 November 2026): once, at onboarding, the app sends the owner's whole
// phone history, kind by kind, oldest last, in chunks of at most 128 readings. Each chunk is an ordinary ingest in history
// mode: it is idempotent on request_id, it never moves the live sync's anchor, and it records the app's own cursor for its
// kind, so an upload that stops resumes from GET progress. Readings older than the owner's retention are ignored (90 days
// without long-history consent). Provider sources are not uploaded here: WHOOP comes from Waldo's own sync, and Oura's terms
// allow AI use only through its own connector with no caching. Finishing (or declining, or having no history) writes the
// health onboarding fact the first report waits on.
export const HEALTH_HISTORY_CURSOR_MAX_V1 = 512;
export const healthHistoryChunkV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  consent_epoch: z.int().nonnegative(),
  timezone: healthTimezoneV1Schema,
  kind: healthSignalV1Schema,
  // Opaque to the backend: where the app resumes this kind after this chunk (a date, a page token).
  cursor: z.string().min(1).max(HEALTH_HISTORY_CURSOR_MAX_V1),
  // Each reading is checked on its own as in health revision 3; a bad one comes back on the receipt, never fails the chunk.
  samples: z.array(z.unknown()).max(HEALTH_INGEST_MAX_CHANGES_V1),
  // The kind's last chunk: the owner's inbox gets one progress fact per kind, with the kind's total, never one per chunk.
  last: z.boolean().optional(),
});
export const healthHistoryReceiptV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  consent_epoch: z.int().nonnegative(),
  accepted: z.int().nonnegative(),
  deleted: z.int().nonnegative(),
  ignored: z.int().nonnegative(),
  cursor: z.string().min(1).max(HEALTH_HISTORY_CURSOR_MAX_V1),
  replayed: z.boolean(),
  rejected: z.array(healthChangeRejectionV1Schema).max(HEALTH_INGEST_MAX_CHANGES_V1).optional(),
});
// long_history: whether readings older than 90 days are kept. horizon: the oldest day ingest keeps (null for no limit), so
// the app reads back only that far; anything older would be counted as ignored. The app reads the full history only when
// storage, model use and long history are all granted (each its own choice in the onboarding health step, none
// pre-ticked); with long history declined it sends the last 90 days.
export const healthHistoryProgressV1Schema = z.strictObject({
  horizon: z.iso.date().nullable(),
  long_history: z.boolean(),
  kinds: z.array(z.strictObject({ source: healthSourceV1Schema, kind: healthSignalV1Schema, cursor: z.string().min(1).max(HEALTH_HISTORY_CURSOR_MAX_V1), chunks: z.int().nonnegative(), samples: z.int().nonnegative() })).max(400),
});
// done: every kind the phone holds was sent. skipped: the owner declined. no_data: the phone holds no history. The first
// finish is the one kept: the onboarding fact is written once, so the app finishes once, after its last chunk.
export const healthHistoryFinishV1Schema = z.strictObject({ request_id: healthRequestIdV1Schema, outcome: z.enum(['done', 'skipped', 'no_data']) });
// The long-history consent (HEALTH_PLANE_AMENDMENT.md): an optional choice of its own in the onboarding health step. With it,
// raw readings are kept with no age limit; withdrawing it returns the owner to 90 days at the next sweep and drops the
// upload's resume cursors. The server owns the epoch (0 before any change); a grant needs live storage consent
// (consent_required otherwise); a stale epoch is epoch_conflict; a request_id is answered once (idempotency_conflict if its
// body differs).
export const healthLongHistoryChangeV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  action: z.enum(['grant', 'withdraw']),
  version: z.int().min(1).max(9999),
  expected_epoch: z.int().nonnegative(),
});
export const healthLongHistoryStateV1Schema = z.strictObject({ long_history: z.enum(['granted', 'withdrawn']), epoch: z.int().nonnegative(), replayed: z.boolean() });
export type HealthHistoryChunkV1 = z.infer<typeof healthHistoryChunkV1Schema>;
export const appHealthHistoryRoutesV1 = [
  { method: 'GET', path: '/app/v1/health/history', response: healthHistoryProgressV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/health/history/chunk', request: healthHistoryChunkV1Schema, response: healthHistoryReceiptV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id' },
  { method: 'POST', path: '/app/v1/health/long-history', request: healthLongHistoryChangeV1Schema, response: healthLongHistoryStateV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id' },
  { method: 'POST', path: '/app/v1/health/history/finish', request: healthHistoryFinishV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id' },
] as const;
