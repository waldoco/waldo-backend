import { z } from 'zod';
import { deviceLocaleV1Schema } from './device-signals';
import {
  replyApprovalPartV1Schema, replyChartSeriesPartV1Schema, replyFilePartV1Schema, replyQuickRepliesPartV1Schema,
  replyFreeWindowPartV1Schema, replyReceiptPartV1Schema, replyVisibilityV1Schema, replyVoicePartV1Schema, REPLY_TEXT_MAX_CHARS,
} from './parts';

export const APP_AGENT_VERSION = 'app.v1' as const;
// The contract revisions an app build reads, as `name=revision` pairs, e.g. `approvals=2`. Installed builds parse
// strictly and drop what they cannot read, so a response grows past a contract's first revision only for a request
// that names a later one. No header, a value that does not parse or a contract it leaves out reads revision 1.
// Names this backend does not know are kept, so a newer build can declare them.
export const APP_CONTRACT_HEADER = 'x-waldo-app-contract' as const;
const contractPair = /^([a-z][a-z0-9_]{0,31})=([1-9][0-9]{0,3})$/;
export const appContractHeaderV1Schema = z.string().max(512).transform((value, ctx) => {
  const revisions: Record<string, number> = {};
  for (const pair of value.split(',')) {
    const match = contractPair.exec(pair);
    if (!match || Object.hasOwn(revisions, match[1]!)) { ctx.addIssue({ code: 'custom', message: 'expected distinct name=revision pairs' }); return z.NEVER; }
    revisions[match[1]!] = Number(match[2]);
  }
  return revisions;
});
export const appContractRevision = (header: string | null | undefined, contract: string): number => {
  const parsed = appContractHeaderV1Schema.safeParse(header);
  return parsed.success && Object.hasOwn(parsed.data, contract) ? parsed.data[contract]! : 1;
};
// The owner's message is as long on the app as on every other surface (OWNER_TEXT_INBOUND_MAX_CHARS, which this directory
// cannot import), with or without an attachment (chat revision 12).
export const APP_SEND_TEXT_MAX_CHARS = 65_536;
// Room for the longest message in its widest JSON (every character a \u escape, six bytes), and the rest of the request.
export const APP_SEND_MAX_WIRE_BYTES = APP_SEND_TEXT_MAX_CHARS * 6 + 4096;
export const appJsonWireBytes = (value: unknown): number => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return Infinity;
  let bytes = 0;
  for (const character of serialized) { const point = character.codePointAt(0)!; bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4; }
  return bytes;
};
export const appSendWireFits = (value: unknown): boolean => appJsonWireBytes(value) <= APP_SEND_MAX_WIRE_BYTES;
// An invite code the console issued (20 symbols, no I, O, 0 or 1). Sign-in admits a new member only
// by its hash, so both the code request and the verify carry it; the app upper-cases first.
const invite = z.string().regex(/^[A-HJ-NP-Z2-9]{20}$/);
export const appCodeRequestSchema = z.strictObject({ email: z.email().max(254), invite: invite.optional() });
export const appCodeResultSchema = z.strictObject({ ok: z.literal(true) });
// phone is the number a new member joins with, in E.164 as the console stores it. It is unverified contact data until the
// owner texts their link code to Waldo from it. A member who already has an account is not changed by it.
const joinPhone = z.string().regex(/^\+[1-9]\d{6,14}$/);
// link is the ticket from an /auth/id_token answer of confirm_with_email_code: with it, the code also confirms that Apple
// or Google identity for later sign-ins. Without it, or with one that expired, the code still signs the owner in.
const signinLink = z.string().min(20).max(2048);
export const appVerifyRequestV1Schema = z.strictObject({ email: z.email().max(254), code: z.string().regex(/^\d{4,10}$/), invite: invite.optional(), phone: joinPhone.optional(), link: signinLink.optional() });
// Sign in with Apple or Google: id_token is the identity token the platform SDK returned. nonce is the raw value whose
// SHA-256, lower-case hex, the app handed the SDK; Supabase hashes it the same way and compares it with the token's nonce
// claim. Supabase also checks the signature, the issuer and that the audience is a client id the provider lists. The owner
// is resolved from the email Supabase confirms, never one the app sends, then as /auth/verify resolves it, with the same
// invite and phone. A token Supabase refuses gets 403 token_refused, and one with no confirmed email 403 no_email (appAuthErrorV1Schema). request_id names the
// attempt for the client's own retries; the backend keeps no record of it, so a repeat may open another session, though it
// never creates a second owner or spends an invite twice. authorization_code is Apple's one-time code from the same sign-in: accepted and
// unused until the backend holds Apple's Sign in with Apple key, after which it is exchanged for the refresh token that
// account deletion revokes with Apple.
const idToken = z.string().max(4096).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
const idTokenNonce = z.string().regex(/^[A-Za-z0-9._~-]{16,128}$/);
const idTokenRequestId = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);
export const appIdTokenRequestV1Schema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('apple'), id_token: idToken, nonce: idTokenNonce, request_id: idTokenRequestId, invite: invite.optional(), phone: joinPhone.optional(), authorization_code: z.string().regex(/^[A-Za-z0-9._-]{16,1024}$/).optional() }),
  z.strictObject({ provider: z.literal('google'), id_token: idToken, nonce: idTokenNonce, request_id: idTokenRequestId, invite: invite.optional(), phone: joinPhone.optional() }),
]);
// absolute_expires_at is when this credential stops working. renew_after, when sent, is when the app should call
// /auth/renew for a new credential.
export const appSessionV1Schema = z.strictObject({
  state: z.literal('active'), session_ref: z.string().regex(/^sess_[a-f0-9]{64}$/),
  account_ref: z.string().regex(/^acct_[a-f0-9]{64}$/), surface: z.literal('app'),
  absolute_expires_at: z.int().nonnegative(), renew_after: z.int().nonnegative().optional(),
});
export const appVerifyResultV1Schema = z.union([
  appSessionV1Schema.extend({ credential: z.string().min(20).max(512) }),
  z.strictObject({ state: z.literal('needs_invite') }),
]);
// confirm_with_email_code: the identity reached an existing owner but has not signed them in before. Nothing is signed in;
// Waldo has emailed a code to `email`, the owner's address, which the token already named. The app sends that code to
// /auth/verify with `link`; the session comes from there, and later sign-ins with this identity go straight through.
export const appIdTokenResultV1Schema = z.union([
  ...appVerifyResultV1Schema.options,
  z.strictObject({ state: z.literal('confirm_with_email_code'), email: z.email().max(254), link: signinLink }),
]);
export const appSignoutResultV1Schema = z.strictObject({ result: z.enum(['revoked', 'already_gone']) });
// A new credential for a new session, and when to renew that. The presented credential keeps working for 5 more
// minutes, then stops; it renews once, so a second renewal of it is refused.
export const appRenewResultV1Schema = appSessionV1Schema.extend({ credential: z.string().min(20).max(512), renew_after: z.int().nonnegative() });
export const appClientMessageIdV1Schema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
// Chat attachments: one voice note, photo or file per message, uploaded first (raw bytes, its type in content-type, its
// kind and its name, percent-encoded UTF-8, in the upload headers) and named by the send. A send naming an upload that is
// not there to take (unknown, expired, already sent, or attachments off) is refused 409 upload_unavailable. A backend that takes none answers 404 at
// APP_CHAT_UPLOAD_PATH, so a build attaches only after an upload there succeeds. An upload not sent within
// APP_CHAT_UPLOAD_TTL_MS is dropped. A sent one is kept only until its message's turn ends: a voice note is read for its
// transcript and not kept; a photo or file is copied into the owner's workspace files where file keeping is on, as on every
// chat surface, and is otherwise not kept.
// Upload failures: 400 (no or unknown kind, empty body, a file without a plain name), 404 (attachments off), 413 (over
// the cap), 415 (a type its kind does not take), 429 (APP_CHAT_UPLOADS_WAITING_MAX unsent uploads, or the rate budget).
export const APP_CHAT_UPLOAD_PATH = '/app/v1/chat/uploads' as const;
export const APP_CHAT_UPLOAD_KIND_HEADER = 'x-waldo-upload-kind' as const;
export const APP_CHAT_UPLOAD_NAME_HEADER = 'x-waldo-upload-name' as const;
export const APP_CHAT_UPLOAD_KINDS = ['voice', 'photo', 'file'] as const;
export type AppChatUploadKind = typeof APP_CHAT_UPLOAD_KINDS[number];
export const APP_CHAT_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const APP_CHAT_UPLOAD_TTL_MS = 60 * 60_000;
export const APP_CHAT_UPLOADS_WAITING_MAX = 4;
// The types a voice note or photo may have, with the extension each is read under. A file may have any type: it is read when
// Waldo can read it and kept either way.
export const APP_CHAT_VOICE_TYPES: Readonly<Record<string, string>> = {
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm',
};
export const APP_CHAT_PHOTO_TYPES: Readonly<Record<string, string>> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
export const appChatUploadIdV1Schema = z.string().regex(/^up_[A-Za-z0-9_-]{22}$/);
export const appChatUploadResultV1Schema = z.strictObject({
  upload_id: appChatUploadIdV1Schema, kind: z.enum(APP_CHAT_UPLOAD_KINDS), bytes: z.int().positive().max(APP_CHAT_UPLOAD_MAX_BYTES), expires_at: z.int().positive(),
});
// With an attachment, `text` may be empty; it holds as much as a message without one, and the turn reads it as the message.
// Chat revision 12 lifted the 1,024-character caption bound; the name is kept for builds that import it.
export const APP_CHAT_CAPTION_MAX_CHARS = APP_SEND_TEXT_MAX_CHARS;
export const appSendFieldsV1Schema = z.strictObject({
  client_message_id: appClientMessageIdV1Schema, text: z.string().trim().max(APP_SEND_TEXT_MAX_CHARS),
  attachments: z.array(z.strictObject({ upload_id: appChatUploadIdV1Schema })).length(1).optional(),
});
export const refineAppSendV1 = (send: Readonly<{ text: string; attachments?: readonly unknown[] | undefined }>, ctx: z.RefinementCtx): void => {
  if (!send.attachments && send.text.length === 0) ctx.addIssue({ code: 'custom', path: ['text'], message: 'a message without an attachment needs text' });
  if (send.attachments && send.text.length > APP_CHAT_CAPTION_MAX_CHARS) ctx.addIssue({ code: 'custom', path: ['text'], message: `a caption holds at most ${APP_CHAT_CAPTION_MAX_CHARS} characters` });
};
export const appSendRequestV1Schema = appSendFieldsV1Schema.superRefine(refineAppSendV1);
export const appSendResultV1Schema = z.strictObject({
  accepted: z.literal(true), message_id: z.string().min(1),
  state: z.enum(['admitted', 'running', 'completed', 'interrupted', 'revoked']).optional(),
});
// Chat revision 2 (`chat=2`): a running message's receipt carries `draft`, the reply written so far, a prefix of the reply
// its transcript row will hold. Revision 1 clients never receive the field.
export const APP_CHAT_DRAFT_REVISION = 2;
// Chat revision 3 (`chat=3`) adds `activity`: what kind of work the running turn's tools are on, from the tool's name only
// (never its arguments or output), and since when (epoch ms). Set when a tool starts; gone once the reply's draft shows or
// the turn ends. Revision 2 receipts never carry it. A closed vocabulary the client words itself; a new kind is a contract
// change the app lane hears of first.
export const APP_CHAT_ACTIVITY_REVISION = 3;
// Chat revision 4 (`chat=4`): a reply may carry `file` parts, one per file its turn produced for the owner (today an exported
// PDF). The app opens one at GET /app/v1/files/<encodeURIComponent(file_ref)> with its own session; file_ref stays opaque.
// A part comes before the receipt part, which stays last, and `text` is unchanged. Revision 3 readers never receive one.
export const APP_CHAT_FILES_REVISION = 4;
export const APP_CHAT_ACTIVITY_KINDS = ['mail', 'calendar', 'tasks', 'web', 'files', 'health', 'memory', 'reminders', 'artifacts', 'settings', 'skills', 'actions', 'working'] as const;
export type AppChatActivityKind = typeof APP_CHAT_ACTIVITY_KINDS[number];
export const appChatActivityV1Schema = z.strictObject({ kind: z.enum(APP_CHAT_ACTIVITY_KINDS), since: z.int().nonnegative() });
export const appMessageReceiptV1Schema=appSendResultV1Schema.extend({state:z.enum(['admitted','running','completed','interrupted','revoked']),closed_reason:z.enum(['interrupted','session_revoked','cancelled','archived','deleted','thread_changed']).optional(),effects_unconfirmed:z.boolean().optional(),draft:z.string().min(1).max(REPLY_TEXT_MAX_CHARS).optional(),activity:appChatActivityV1Schema.optional()});
export const appMessagePartV1Schema = z.union([
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({ type: z.literal('operation'), operation_id: z.string(), state: z.enum(['admitted', 'running', 'completed', 'interrupted', 'revoked']), message: z.string() }),
  z.strictObject({ type: z.literal('artifact'), artifact_id: z.string(), revision: z.int().positive(), title: z.string(), download_path: z.string() }),
  replyApprovalPartV1Schema, replyQuickRepliesPartV1Schema, replyChartSeriesPartV1Schema, replyFilePartV1Schema, replyVoicePartV1Schema,
  replyReceiptPartV1Schema, replyFreeWindowPartV1Schema,
]);
// Chat revision 6 (`chat=6`): a main-chat reply the owner rated carries `rating`, so a rating survives a relaunch. An unrated
// reply, a user row and every thread row leave the key out, and revisions below 6 never receive it.
export const APP_CHAT_RATING_REVISION = 6;
// Chat revision 7 (`chat=7`): a main-chat reply carries `memory_used`, the notes Waldo had in front of it for that message:
// the claims its recall matched to the message and the ones it opened with read_memory. It is what the turn looked up, not
// proof it relied on each one, so the app shows it as "memory looked at: X, Y". Each is a claim as it reads now (a claim the
// owner has since forgotten or retired is left out), at most APP_CHAT_MEMORY_USED_MAX_V1, newest-shown last, text as plain
// text. A reply that looked up nothing, a user row, a thread row and revisions below 7 leave the key out.
export const APP_CHAT_MEMORY_USED_REVISION = 7;
export const APP_CHAT_MEMORY_USED_MAX_V1 = 8;
// Chat revision 10 (`chat=10`): a reply that carries a free-window offer's approval part also carries a free_window part naming
// it (parts.ts). Revisions below 9 receive the approval part alone, which shows the same offer as a full card.
export const APP_CHAT_FREE_WINDOW_REVISION = 10;
// Chat revision 8 (`chat=8`): a reply Waldo drew a chart in carries it as a `chart_series` part, after its text and before
// its receipt. Its `fallback_text` is the chart's `alt_text`. Below 8 no chart part is sent: the reply's `text` carries each
// chart's alt text instead, after the reply's own words and before its receipt line, so an older build shows what the chart says.
export const APP_CHAT_CHART_REVISION = 8;
// Chat revision 11 (`chat=11`): a chart of the owner's own readings is a `chart_series` part too, but the reply keeps only its
// query. Each read of the chat re-reads the health plane for it, so the points exist only in that response. A build below 11,
// a read with sharing off or nothing to draw, and a page past its live-read budget get the chart's alt text in `text`, in the
// same place as below 8.
export const APP_CHAT_HEALTH_CHART_REVISION = 11;
// Chat revision 12: the owner's message may be up to APP_SEND_TEXT_MAX_CHARS characters, with or without an attachment, where it
// was 4,000 (1,024 beside an attachment). A build that sends no more than before reads every answer as before.
export const APP_CHAT_LONG_TEXT_REVISION = 12;
export const appMemoryUsedV1Schema = z.strictObject({ id: z.string().regex(/^memory:claim:[1-9][0-9]{0,15}$/), text: z.string().min(1).max(300) });
// `text` is never empty when `parts` holds anything other than a text part, so a reader that draws only `text`
// always shows the message. `created_at` is epoch ms when the row was stored; rows stored before the time
// was kept have none, and no time is ever invented for them.
export const appMessageV1Schema = z.strictObject({
  id: z.string(), role: z.enum(['user', 'assistant']), text: z.string(), parts: z.array(appMessagePartV1Schema),
  channel: z.string(), parent_id: z.string().nullable(), visibility: replyVisibilityV1Schema.optional(),
  created_at: z.int().nonnegative().optional(),
  rating: z.enum(['up', 'down']).optional(),
  memory_used: z.array(appMemoryUsedV1Schema).min(1).max(APP_CHAT_MEMORY_USED_MAX_V1).optional(),
});
// The history row `id`, URL-encoded in a path.
export const appMessageIdV1Schema = z.string().min(1).max(256);
// Only assistant messages can be rated; any other id is not found. A rating changes style and which messages
// arrive, never what is true or what Waldo may do. null clears it. Repeating a request_id returns its first result.
export const appRatingRequestV1Schema = z.strictObject({ request_id: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/), rating: z.enum(['up', 'down']).nullable() });
export const appRatingResultV1Schema = z.strictObject({ request_id: appRatingRequestV1Schema.shape.request_id, message_id: appMessageIdV1Schema, rating: appRatingRequestV1Schema.shape.rating });
export const appHistoryResultV1Schema = z.strictObject({ messages: z.array(appMessageV1Schema), next_cursor: z.string().nullable() });
// Codes name the non-generic failures a client can act on. The generic error stays code-free, so a
// pre-authentication answer cannot say whether an address is invited. step_up_required (403): the action needs a sign-in
// from the last two hours; the app signs in again (an email code, Apple or Google) and retries it.
export const appErrorCodeV1Schema = z.enum(['client_message_id_reused', 'inbox_full', 'request_reused', 'stale_read', 'no_longer_eligible', 'receipt_capacity', 'step_up_required']);
export const appProblemV1Schema = z.strictObject({ error: z.string(), code: appErrorCodeV1Schema.optional(), message: z.string().max(1000).optional() })
  .refine(problem => problem.error !== 'unavailable' || problem.code === undefined, { error: 'the generic error carries no code', path: ['code'] });
// "Connect iMessage": a one-time code the owner sends from their own iPhone to the Waldo iMessage address, which
// links that number to their own Waldo. send_url opens Messages with the text filled in. 503 where the shared
// Waldo number is not configured.
export const appIMessageLinkCodeV1Schema = z.strictObject({
  code: z.string().regex(/^[A-HJ-NP-Z2-9]{10}$/), text: z.string().regex(/^waldo [A-HJ-NP-Z2-9]{10}$/),
  address: z.string().min(3).max(320), send_url: z.string().startsWith('sms:').max(512), expires_in_seconds: z.literal(600),
});
// Before sign-in: whether this server admits a new account with no invite. Open, sign-up asks for no invite code; closed, it
// does. A Worker without the route answers 404, which reads as closed.
export const appAuthOptionsV1Schema = z.strictObject({ open_signup: z.boolean() });
// Auth revision 2 (`auth=2` in APP_CONTRACT_HEADER). A build that names it gets specific answers where revision 1 has only
// needs_invite, and is asked before a sign-in creates an account:
// - code_invalid: the email code did not verify (wrong, expired or used). Nothing else was checked.
// - join_refused: the person proved the mailbox or the token, but no account could be made. reason signup_closed: this server
//   takes no new accounts; join_limited: too many new accounts from this network or for this email today, try tomorrow;
//   account_conflict: another Waldo account holds this email (a suspended or unbound one), which only support can sort.
// - new_account: the person proved the mailbox or the token and no Waldo account has this email. Nothing was created. The app
//   asks "Create a new Waldo account for <email>?" and sends `ticket` to /auth/join on a yes, or goes back to sign in with the
//   address they used before. The ticket is good for APP_JOIN_TICKET_SECONDS and is bound to the proven identity: it
//   creates that one account or signs into it, never another.
// A revision 1 build keeps needs_invite for every refusal and is joined at once, as before.
export const APP_AUTH_CONTRACT_REVISION = 2 as const;
export const APP_JOIN_TICKET_SECONDS = 15 * 60;
export const appJoinRefusalV2Schema = z.enum(['signup_closed', 'join_limited', 'account_conflict']);
const joinTicket = z.string().min(20).max(2048);
const appSignedInV1Schema = appSessionV1Schema.extend({ credential: z.string().min(20).max(512) });
const joinRefused = z.strictObject({ state: z.literal('join_refused'), reason: appJoinRefusalV2Schema });
const newAccount = z.strictObject({ state: z.literal('new_account'), email: z.email().max(254), ticket: joinTicket });
export const appVerifyResultV2Schema = z.union([appSignedInV1Schema, z.strictObject({ state: z.literal('code_invalid') }), joinRefused, newAccount]);
export const appIdTokenResultV2Schema = z.union([appSignedInV1Schema, joinRefused, newAccount,
  z.strictObject({ state: z.literal('confirm_with_email_code'), email: z.email().max(254), link: signinLink })]);
// The yes to new_account. phone is the number the new account starts with, unverified, as on /auth/verify. A ticket that is
// forged, expired or bound to another server is refused 403 ticket_invalid: sign in again. A Worker without the route answers
// 404; a revision 2 build is only ever sent new_account by a Worker that has it.
export const appJoinRequestV1Schema = z.strictObject({ ticket: joinTicket, phone: joinPhone.optional() });
export const appJoinResultV1Schema = z.union([appSignedInV1Schema, joinRefused]);
// The `error` an unauthenticated auth route answers a refusal with, at every revision. 403 invalid_request: the body does not
// parse. 403 signup_closed (/auth/code): no code was sent, because this address has no account and the server takes no new
// ones. 429 rate_limited, with retry-after in seconds. 403 token_refused / no_email (/auth/id_token): the provider's token was
// refused, or it carries no confirmed email. 403 ticket_invalid (/auth/join). 503 unavailable. /auth/code answers 200 only when a
// code was sent.
export const appAuthErrorV1Schema = z.strictObject({ error: z.enum(['invalid_request', 'signup_closed', 'rate_limited', 'token_refused', 'no_email', 'ticket_invalid', 'unavailable']) });
// The phone's own IANA time zone, sent when the app opens and when the zone changes. A zone that is not yet confirmed takes it
// and is confirmed by it, and later reports move it while the phone is still its source. A zone the owner chose themselves
// (timezone.set, the console, or asking Waldo) wins: it is answered back with source owner and changed false. Not location: it
// needs no place consent. An owner held for their agreements is refused 409 agreements_required, so the app reports again
// after them. A Worker without the route answers 404.
export const APP_DEVICE_TIMEZONE_PATH = '/app/v1/device/timezone' as const;
// locale (device contract revision 1, device-signals.ts): the phone's language tag, sent beside the zone. A Worker before that
// revision refuses the key, so the app adds it only when the handshake serves `device`.
export const appDeviceTimezoneRequestV1Schema = z.strictObject({ timezone: z.string().min(1).max(64).regex(/^[A-Za-z0-9_+\-/]+$/), locale: deviceLocaleV1Schema.optional() });
export const appDeviceTimezoneResultV1Schema = z.strictObject({ timezone: z.string().min(1).max(64), source: z.enum(['device', 'owner']), changed: z.boolean() });
// The phone's focus, sent when it changes and when the app opens: sleeping (the phone's sleep focus is on), focused (another
// focus or do-not-disturb is on) or off, with the moment the phone saw it, as an ISO time with its offset. Waldo reads it as
// a fact about the owner's night; it is device state, not a sleep reading, and keeps no history and no report time: each
// report replaces the one in force, and one that arrives more than 15 minutes after the phone saw it is not taken and is
// answered with the state in force (off when none) and changed false. A Worker without the route, or with it off, answers
// 404; the app may stop sending for the session and try again on its next open, and Waldo keeps reading the owner's day.
export const APP_DEVICE_FOCUS_PATH = '/app/v1/device/focus' as const;
export const appDeviceFocusStateV1Schema = z.enum(['sleeping', 'focused', 'off']);
// at: the moment the phone saw the state, as a time with its offset or as epoch milliseconds (what the app sends).
export const appDeviceFocusRequestV1Schema = z.strictObject({ state: appDeviceFocusStateV1Schema, at: z.union([z.iso.datetime({ offset: true }), z.int().min(100_000_000_000).max(9_999_999_999_999)]) });
export const appDeviceFocusResultV1Schema = z.strictObject({ state: appDeviceFocusStateV1Schema, changed: z.boolean() });
export const appCoreRoutesV1 = [
  { method: 'GET', path: '/app/v1/auth/options', response: appAuthOptionsV1Schema, authenticated: false, success_status: 200 },
  { method: 'POST', path: '/app/v1/auth/code', request: appCodeRequestSchema, response: appCodeResultSchema, authenticated: false, success_status: 200 },
  { method: 'POST', path: '/app/v1/auth/verify', request: appVerifyRequestV1Schema, response: appVerifyResultV1Schema, authenticated: false, success_status: 200 },
  // A Worker without this route answers 404; the app then offers the email code only.
  { method: 'POST', path: '/app/v1/auth/id_token', request: appIdTokenRequestV1Schema, response: appIdTokenResultV1Schema, authenticated: false, success_status: 200 },
  { method: 'POST', path: '/app/v1/auth/join', request: appJoinRequestV1Schema, response: appJoinResultV1Schema, authenticated: false, success_status: 200 },
  { method: 'POST', path: APP_DEVICE_TIMEZONE_PATH, request: appDeviceTimezoneRequestV1Schema, response: appDeviceTimezoneResultV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: APP_DEVICE_FOCUS_PATH, request: appDeviceFocusRequestV1Schema, response: appDeviceFocusResultV1Schema, authenticated: true, success_status: 200 },
  { method: 'GET', path: '/app/v1/session', response: appSessionV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/auth/signout', response: appSignoutResultV1Schema, authenticated: true, success_status: 200 },
  // A Worker without this route answers 404; the app then keeps its credential.
  { method: 'POST', path: '/app/v1/auth/renew', response: appRenewResultV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/channels/imessage/link-code', response: appIMessageLinkCodeV1Schema, authenticated: true, success_status: 200 },
  { method:'GET', path:'/app/v1/chat/main/messages/{client_message_id}',response:appMessageReceiptV1Schema,authenticated:true,success_status:200 },
  { method: 'GET', path: '/app/v1/chat/main', response: appHistoryResultV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/chat/main/messages', request: appSendRequestV1Schema, response: appSendResultV1Schema, authenticated: true, success_status: 202, max_request_bytes: APP_SEND_MAX_WIRE_BYTES },
  // Stops that turn. A turn that already closed returns its recorded receipt; an effect dispatched before the
  // stop leaves effects_unconfirmed true. A Worker without this route answers 404.
  { method: 'POST', path: '/app/v1/chat/main/messages/{client_message_id}/cancel', response: appMessageReceiptV1Schema, authenticated: true, success_status: 200 },
  { method: 'PUT', path: '/app/v1/chat/main/messages/{message_id}/rating', request: appRatingRequestV1Schema, response: appRatingResultV1Schema, authenticated: true, success_status: 200 },
] as const;

export type AppSessionV1 = z.infer<typeof appSessionV1Schema>;
export type AppSendV1 = z.infer<typeof appSendRequestV1Schema>;
export type AppMessageV1 = z.infer<typeof appMessageV1Schema>;
