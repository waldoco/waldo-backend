import { z } from 'zod';
import { epochMsV1Schema } from './parts';

// The activity log (rebuild ruling 18): one app screen of everything Waldo did, said first, or chose not to do, newest first,
// each with the reason Waldo gave and, while it can still be undone, the undo. Served from the told-today record; the words are
// Waldo's own. `activity=1` in the app contract header.
export const APP_ACTIVITY_CONTRACT_REVISION = 1;
export const APP_ACTIVITY_PAGE_MAX_V1 = 50;
const line = (max: number) => z.string().min(1).max(max).regex(/\S/);
export const appActivityKindV1Schema = z.enum(['did', 'said', 'declined']);
export const appActivitySurfaceV1Schema = z.enum(['app', 'whatsapp', 'imessage', 'email', 'push', 'telegram']);
// The owner's feedback already on the item, so the app shows it without a second read.
export const appActivityFeedbackV1Schema = z.strictObject({
  reactions: z.array(z.string().min(1).max(32)).max(20), edited: z.boolean(), undone: z.boolean(),
});
export const appActivityItemV1Schema = z.strictObject({
  id: z.string().min(1).max(200), at: epochMsV1Schema, kind: appActivityKindV1Schema, surface: appActivitySurfaceV1Schema.nullable(),
  text: line(8_000), reason: line(1_000).nullable(),
  // Present while the action can be undone; POST /app/v1/activity/undo with its token.
  undo: z.strictObject({ token: z.string().min(1).max(200), until: epochMsV1Schema }).nullable(),
  feedback: appActivityFeedbackV1Schema,
}).refine(item => item.kind !== 'declined' || item.reason !== null, { error: 'a declined item says why', path: ['reason'] })
  .refine(item => item.kind === 'did' || item.undo === null, { error: 'only an action can be undone', path: ['undo'] });
export const appActivityPageV1Schema = z.strictObject({
  items: z.array(appActivityItemV1Schema).max(APP_ACTIVITY_PAGE_MAX_V1),
  // Opaque: pass back as ?cursor= for the next page; null at the end of what is kept (eight days).
  next_cursor: z.string().min(1).max(200).nullable(),
});
export const appActivityUndoRequestV1Schema = z.strictObject({ token: z.string().min(1).max(200), request_id: z.uuid() });
export const appActivityUndoResultV1Schema = z.strictObject({ state: z.enum(['undone', 'expired', 'unknown', 'not_found']) });
export type AppActivityItemV1 = z.infer<typeof appActivityItemV1Schema>;
export type AppActivityPageV1 = z.infer<typeof appActivityPageV1Schema>;

// What is running now (the talk-while-it-works pattern): background work the owner can watch and stop while chat goes on. When a
// task finishes, the brain tells the owner on their surface; the app re-reads this on a 'activity' sync.
export const appRunningItemV1Schema = z.strictObject({
  id: z.string().min(1).max(120), title: line(200), started_at: epochMsV1Schema,
  state: z.enum(['queued', 'running', 'waiting_on_owner']), progress: line(280).nullable(), stoppable: z.boolean(),
});
export const appRunningPageV1Schema = z.strictObject({ items: z.array(appRunningItemV1Schema).max(20) });
export const appRunningStopRequestV1Schema = z.strictObject({ id: z.string().min(1).max(120), request_id: z.uuid() });
export const appRunningStopResultV1Schema = z.strictObject({ state: z.enum(['stopping', 'already_finished', 'not_found']) });
