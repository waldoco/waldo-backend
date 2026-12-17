import { Parser } from 'htmlparser2';
import { constantTimeEqual } from './constant-time.ts';
import { extractArtifacts } from '../security/artifact-hygiene.ts';
import { withRequestTimeout } from '../identity/request-timeout.ts';
// Google connector for the owner's own accounts: OAuth offline grants, Calendar reads and Gmail.
// Consent asks once for the combined set (owner ruling 2026-09-24 13:31, reversing W3's per-feature asks):
// calendar + mail + tasks in a single dialog. Scope is not permission: each tool still gates its own effects.
// Unverified app, so only listed test users can connect (post-mvp-cleanup: Google verification).
// gmail.compose stays until Waldo keeps its own drafts (W6 follow-up loop); then it goes (post-mvp-cleanup).
const AUTH = 'https://www.googleapis.com/auth/';
export const GOOGLE_FEATURE_SCOPES = {
  calendar: [`${AUTH}calendar.events`],
  availability: [`${AUTH}calendar.events.freebusy`],
  // Which calendars the owner can see. Explicit and read-only: event access alone cannot name them.
  calendar_list: [`${AUTH}calendar.calendarlist.readonly`],
  mail: [`${AUTH}gmail.readonly`, `${AUTH}gmail.send`, `${AUTH}gmail.compose`],
  tasks: [`${AUTH}tasks`],
  // Read-only Workspace scopes for Google's MCP servers (draft: takes effect only when the owner deploys it
  // and reconnects). Write scopes stay out until a separate approval-gated slice.
  drive: [`${AUTH}drive.readonly`],
  docs: [`${AUTH}drive.readonly`, `${AUTH}documents.readonly`],
  sheets: [`${AUTH}drive.readonly`, `${AUTH}spreadsheets.readonly`],
  slides: [`${AUTH}drive.readonly`, `${AUTH}presentations.readonly`],
  // Saved contacts and the people the owner has mailed (Google's "other contacts"), read only.
  contacts: [`${AUTH}contacts.readonly`, `${AUTH}contacts.other.readonly`],
} as const;
export type GoogleFeature = keyof typeof GOOGLE_FEATURE_SCOPES;
// Never granted implicitly: legacy null-scope grants do not hold these.
const EXPLICIT_FEATURES: readonly GoogleFeature[] = ['drive', 'docs', 'sheets', 'slides', 'contacts'];
export const isGoogleFeature = (value: string): value is GoogleFeature => Object.hasOwn(GOOGLE_FEATURE_SCOPES, value);
// Legacy null grants retain old features, never a newly introduced availability or calendar-list scope.
export const googleHas = (scopes: readonly string[] | null | undefined, feature: GoogleFeature): boolean =>
  feature === 'availability'
    ? ['calendar.events.freebusy','calendar.freebusy','calendar.readonly','calendar'].some(scope => scopes?.includes(`${AUTH}${scope}`) ?? false)
    : feature === 'calendar_list'
    ? ['calendar.calendarlist.readonly','calendar.calendarlist','calendar.readonly','calendar'].some(scope => scopes?.includes(`${AUTH}${scope}`) ?? false)
    : EXPLICIT_FEATURES.includes(feature)
      ? GOOGLE_FEATURE_SCOPES[feature].every((scope) => scopes?.includes(scope) ?? false)
      : scopes === null || GOOGLE_FEATURE_SCOPES[feature].every((scope) => scopes?.includes(scope) ?? false);

export const GOOGLE_CALLBACK_PATH = '/oauth/google/callback';

export type GoogleApp = Readonly<{ clientId: string; clientSecret: string; redirectUri: string }>;
// What Google says about the account at connect, validated by shape only (parseGoogleProfile). A provider fact, not the owner's word.
export type GoogleProfile = Readonly<{ name?: string; given_name?: string; family_name?: string; phone?: string; picture?: string }>;
export type GoogleTokens = Readonly<{ refresh_token: string; email?: string; scopes?: readonly string[] | null; profile?: GoogleProfile }>;
type Fetch = typeof fetch;

export const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`google-oauth-state:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))));
}

// The state names the owner's Durable Object (to route the callback) and a one-time nonce whose
// record, expiry and PKCE verifier live in that Durable Object. The MAC lets the Worker drop forged
// callbacks before waking anything.
// The surface that started the flow (telegram, whatsapp, dashboard, app) rides in the signed
// state so the completion page can route the owner back where they came from. Unknown or
// tampered surfaces fail verification; the page falls back to the console.
export const CONSENT_SURFACES = ['telegram', 'whatsapp', 'dashboard', 'app'] as const;
export type ConsentSurface = (typeof CONSENT_SURFACES)[number];

export async function consentState(secret: string, owner: string, nonce: string, surface?: ConsentSurface): Promise<string> {
  const body = surface ? `${owner}.${nonce}.${surface}` : `${owner}.${nonce}`;
  return `${body}.${await sign(secret, body)}`;
}

// The owner is the Durable Object name, which may hold dots, so split from the right.
export async function readConsentState(secret: string, state: string): Promise<Readonly<{ owner: string; nonce: string; surface?: ConsentSurface }> | null> {
  const parts = state.split('.');
  const mac = parts[parts.length - 1];
  if (!mac || parts.length < 3) return null;
  // Surface-aware shape first: owner.nonce.surface.mac, owner itself dotted. The MAC binds the
  // exact layout, so a surface moved or edited by hand fails both shapes.
  if (parts.length >= 4) {
    const surface = parts[parts.length - 2] ?? '';
    const nonce = parts[parts.length - 3] ?? '';
    const owner = parts.slice(0, -3).join('.');
    if (owner && nonce && (CONSENT_SURFACES as readonly string[]).includes(surface)) {
      const body = `${owner}.${nonce}.${surface}`;
      if (constantTimeEqual(await sign(secret, body), mac)) return { owner, nonce, surface: surface as ConsentSurface };
    }
  }
  const nonce = parts[parts.length - 2] ?? '';
  const owner = parts.slice(0, -2).join('.');
  if (!owner || !nonce) return null;
  return constantTimeEqual(await sign(secret, `${owner}.${nonce}`), mac) ? { owner, nonce } : null;
}

// The account's name and picture (the profile scope's ID token claims) and phone number are read once, at connect. Neither is a
// feature: no tool is gated on them, and a grant without them connects as before.
export const GOOGLE_PHONE_SCOPE = `${AUTH}user.phonenumbers.read`;
export const GOOGLE_CONSENT_SCOPES: readonly string[] = ['openid', 'email', 'profile', ...GOOGLE_FEATURE_SCOPES.calendar, ...GOOGLE_FEATURE_SCOPES.availability, ...GOOGLE_FEATURE_SCOPES.calendar_list, ...GOOGLE_FEATURE_SCOPES.mail, ...GOOGLE_FEATURE_SCOPES.tasks, ...new Set([...GOOGLE_FEATURE_SCOPES.drive, ...GOOGLE_FEATURE_SCOPES.docs, ...GOOGLE_FEATURE_SCOPES.sheets, ...GOOGLE_FEATURE_SCOPES.slides]), ...GOOGLE_FEATURE_SCOPES.contacts, GOOGLE_PHONE_SCOPE];

export const GOOGLE_AUTH_ORIGIN = 'https://accounts.google.com';
// loginHint is the subject of the Google identity the owner signs in with: Google goes to that account (or asks it to sign in)
// instead of showing the account chooser, and still shows its consent. Without one, the chooser lets the owner pick any account.
export function googleConsentUrl(app: GoogleApp, state: string, codeChallenge: string, loginHint?: string): string {
  const url = new URL('/o/oauth2/v2/auth', GOOGLE_AUTH_ORIGIN);
  url.search = new URLSearchParams({
    client_id: app.clientId, redirect_uri: app.redirectUri, response_type: 'code', scope: GOOGLE_CONSENT_SCOPES.join(' '),
    access_type: 'offline', prompt: loginHint ? 'consent' : 'consent select_account', ...(loginHint ? { login_hint: loginHint } : {}), include_granted_scopes: 'true', state,
    code_challenge: codeChallenge, code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

const tokenFailure = (status: number, code?: unknown): GoogleTokenError => {
  if (status === 429 || status >= 500 || code === 'temporarily_unavailable' || code === 'server_error') return new GoogleTokenError('transient', status);
  if (code === 'invalid_grant') return new GoogleTokenError('auth', status);
  if (code === 'invalid_client' || code === 'unauthorized_client') return new GoogleTokenError('configuration', status);
  return new GoogleTokenError('protocol', status);
};

async function token(app: GoogleApp, body: Record<string, string>, fetcher: Fetch): Promise<{ access_token: string; expires_in?: number; refresh_token?: string; id_token?: string; scope?: string }> {
  let response: Response;
  try {
    response = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...body }).toString(),
    });
  } catch {
    throw new GoogleTokenError('transient');
  }
  let json: { access_token?: string; expires_in?: unknown; refresh_token?: string; id_token?: string; scope?: string; error?: unknown } | null;
  try { json = await response.json() as typeof json; }
  catch (error) {
    if (error instanceof SyntaxError || !response.ok) throw tokenFailure(response.status);
    throw new GoogleTokenError('transient');
  }
  if (!response.ok || !json || typeof json.access_token !== 'string' || !json.access_token) throw tokenFailure(response.status, json?.error);
  const { expires_in: expiresIn, ...rest } = json;
  return { ...rest as { access_token: string; refresh_token?: string; id_token?: string; scope?: string }, ...(typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? { expires_in: expiresIn } : {}) };
}

// Shape checks only: a name is a non-blank string of at most 100 characters with no control characters, and the phone is
// E.164. A value that fails is dropped whole, never trimmed or reformatted, and no other key is kept.
const PROFILE_TEXT_MAX = 100;
const E164 = /^\+[1-9]\d{6,14}$/;
const profileText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' && value.length <= PROFILE_TEXT_MAX && !/\p{Cc}/u.test(value) ? value : undefined;
// The picture is kept only as an https address on Google's profile image hosts, the one place Waldo fetches it from.
const GOOGLE_PICTURE_HOST = /^lh[3-6]\.googleusercontent\.com$/;
const GOOGLE_PICTURE_URL_MAX = 2048;
export const googlePictureUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length > GOOGLE_PICTURE_URL_MAX) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  return url.protocol === 'https:' && GOOGLE_PICTURE_HOST.test(url.hostname) && !url.port && !url.username && !url.password && url.href === value ? value : undefined;
};
export const parseGoogleProfile = (value: unknown): GoogleProfile => {
  const record = isObject(value) ? value : {};
  const phone = typeof record.phone === 'string' && E164.test(record.phone) ? record.phone : undefined;
  const fields = { name: profileText(record.name), given_name: profileText(record.given_name), family_name: profileText(record.family_name), phone, picture: googlePictureUrl(record.picture) };
  return Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined));
};

// The primary number's canonical form, else the first number that has one; accepted only as E.164.
export const peoplePhone = (body: unknown): string | undefined => {
  const numbers = isObject(body) && Array.isArray(body.phoneNumbers) ? body.phoneNumbers.filter(isObject) : [];
  const canonical = (entry: Record<string, unknown>) => (typeof entry.canonicalForm === 'string' ? entry.canonicalForm : undefined);
  const primary = numbers.find((entry) => isObject(entry.metadata) && entry.metadata.primary === true);
  const chosen = (primary && canonical(primary)) ?? numbers.map(canonical).find((form) => form !== undefined);
  return chosen !== undefined && E164.test(chosen) ? chosen : undefined;
};

const PEOPLE_PHONE_TIMEOUT_MS = 2_000;
// Best effort by design: the connect never waits past the bound or fails for the phone. Any refusal, timeout or odd body
// means no phone, and nothing about it is logged (the failure would carry nothing the owner can act on).
async function peopleMePhone(accessToken: string, fetcher: Fetch, timeoutMs: number): Promise<string | undefined> {
  try {
    const response = await fetcher('https://people.googleapis.com/v1/people/me?personFields=phoneNumbers', { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(timeoutMs) });
    return response.ok ? peoplePhone(await response.json()) : undefined;
  } catch {
    return undefined;
  }
}

// The ID token's payload is base64url UTF-8 JSON. Decoding through bytes keeps a name outside ASCII intact.
const idTokenClaims = (idToken: string): Record<string, unknown> => {
  const binary = atob(idToken.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))) as Record<string, unknown>;
};

export async function exchangeGoogleCode(app: GoogleApp, code: string, fetcher: Fetch = fetch, codeVerifier?: string, phoneTimeoutMs = PEOPLE_PHONE_TIMEOUT_MS): Promise<GoogleTokens> {
  const result = await token(app, { code, grant_type: 'authorization_code', redirect_uri: app.redirectUri, ...(codeVerifier ? { code_verifier: codeVerifier } : {}) }, fetcher);
  if (!result.refresh_token) throw new Error('google returned no refresh token');
  const claims = result.id_token ? idTokenClaims(result.id_token) : {};
  const scopes = (result.scope ?? '').split(' ').filter(Boolean);
  const phone = scopes.includes(GOOGLE_PHONE_SCOPE) ? await peopleMePhone(result.access_token, fetcher, phoneTimeoutMs) : undefined;
  const profile = parseGoogleProfile({ name: claims.name, given_name: claims.given_name, family_name: claims.family_name, phone, picture: claims.picture });
  return { refresh_token: result.refresh_token, scopes, ...(typeof claims.email === 'string' && claims.email ? { email: claims.email } : {}), profile };
}

// The kind of a block of protected time Waldo created, kept in a private property on the event in the calendar Waldo
// wrote it to: calendar demand leaves rest out of Weight and counts deep work.
export type CalendarBlock = 'rest' | 'deep_work';
// Waldo's rest blocks on one calendar, and the other events inside their windows that keep that time busy. All-day
// events keep their dates.
export type RestBlocks = Readonly<{ blocks: readonly Readonly<{ start: string; end: string }>[]; others: readonly Readonly<{ start: string; end: string; all_day: boolean }>[] }>;
export type CalendarItem = Readonly<{ id: string; title: string; start: string; end: string; all_day: boolean; location?: string; description?: string; attendees?: number; etag?: string; operation_marker?: string;
  status?: 'confirmed' | 'tentative' | 'cancelled'; updated?: string; recurring_event_id?: string; original_start?: string; source_url?: string; attendee_names?: readonly string[];
  attendee_emails?: readonly string[]; conference_url?: string; attachments?: readonly CalendarAttachment[]; owner_status?: 'organizer' | 'accepted';
  // Google's own kind for the event (default, focusTime, outOfOffice, workingLocation, fromGmail, birthday).
  event_type?: string;
  // The event carries the private mark Waldo writes on the events it creates.
  waldo_made?: true;
  // The event's iCal UID, the one id a phone calendar shares with Google for the same meeting.
  ical_uid?: string }>;
export type CalendarAttachment = Readonly<{ title: string; file_id?: string }>;
// Whether Google emails the guests about a write. Left out, Google emails no one.
export type CalendarSendUpdates = 'all' | 'none';
export type CalendarWriteOptions = Readonly<{ calendarId?: string; sendUpdates?: CalendarSendUpdates }>;
// A move can also rename the event in its slot.
// description replaces the event's notes; an empty one clears them.
export type CalendarMoveOptions = CalendarWriteOptions & Readonly<{ title?: string; description?: string }>;

// Provider-internal etags are unnecessary in model-facing context. Keep them in the
// connector API for concurrency (moveEvent/cancelEvent), not in a card prompt. Attendee emails,
// the join link, attachments and the owner's status stay out of the shared card projection; meeting
// prep adds the link and attachment titles itself.
export const calendarPromptProjection = (event: CalendarItem): Omit<CalendarItem, 'etag' | 'operation_marker' | 'attendee_emails' | 'conference_url' | 'attachments' | 'owner_status' | 'waldo_made' | 'ical_uid'> => {
  const { etag: _etag, operation_marker: _marker, attendee_emails: _emails, conference_url: _link, attachments: _attachments, owner_status: _status, waldo_made: _made, ical_uid: _uid, ...projection } = event;
  return projection;
};

// Keep provider-internal IDs out of prompts, but preserve subject and snippet as user data.
// The scribe checks exact session canaries rather than rejecting any 16-hex value;
// a tracking string in mail text must not be silently replaced with [id].
export const mailPromptProjection = (item: MailItem): Omit<MailItem, 'id' | 'thread_id'> => {
  const { id: _id, thread_id: _threadId, ...projection } = item;
  return projection;
};

// Structured provider evidence only (never message text): google.rpc.ErrorInfo.reason, or the legacy
// errors[].reason, exactly the pair drive-rest.ts already trusts. Anything else stays undefined.
export type GoogleErrorReason = 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' | 'SERVICE_DISABLED';
export class GoogleError extends Error {
  constructor(readonly status: number, message: string, readonly reason?: GoogleErrorReason) { super(message); }
}
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export type GoogleTokenFailure = 'auth' | 'transient' | 'configuration' | 'protocol';
export class GoogleTokenError extends GoogleError {
  constructor(readonly kind: GoogleTokenFailure, readonly providerStatus?: number) {
    super(kind === 'auth' ? 401 : kind === 'transient' && providerStatus && (providerStatus === 429 || providerStatus >= 500) ? providerStatus : 502, kind === 'auth' ? 'google token failed: invalid_grant' : `google token ${kind} failure`);
    this.name = 'GoogleTokenError';
  }
}

export const googleErrorReason = (body: unknown): GoogleErrorReason | undefined => {
  const error = isObject(body) && isObject(body.error) ? body.error : undefined;
  const info = Array.isArray(error?.details) ? error.details.find((d) => isObject(d) && d['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && d.domain === 'googleapis.com') : undefined;
  const legacy = Array.isArray(error?.errors) ? error.errors.filter(isObject).map((item) => item.reason) : [];
  if ((isObject(info) && info.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') || legacy.includes('insufficientPermissions')) return 'ACCESS_TOKEN_SCOPE_INSUFFICIENT';
  if ((isObject(info) && info.reason === 'SERVICE_DISABLED') || legacy.includes('accessNotConfigured')) return 'SERVICE_DISABLED';
  return undefined;
};
export type CalendarChange = Omit<CalendarItem, 'status'> & Readonly<{ status: string; created: string }>;
// labels: Gmail's labels on the message, its inbox tab (CATEGORY_UPDATES, CATEGORY_PROMOTIONS...) among them.
// to and cc name who a message went to, so the owner's sent mail shows who they write to.
export type MailItem = Readonly<{ id: string; thread_id: string; from: string; to?: string; cc?: string; subject: string; snippet: string; at: string; labels?: readonly string[] }>;
// What changed in the mailbox since a history id. A cursor Google no longer knows is re-based on the mailbox's current
// history id with no changes; the caller reads the gap the older way.
export type MailLabelChange = Readonly<{ message_id: string; thread_id: string; change: 'read' | 'archived' | 'starred' }>;
export type MailDelta = Readonly<{ state: 'delta'; history_id: string; added: readonly MailItem[]; labels: readonly MailLabelChange[]; left_out: number }>
  | Readonly<{ state: 'rebased'; history_id: string }>
  // More history than the page cap: the mailbox's current history id, to be read up to the older way.
  | Readonly<{ state: 'capped'; history_id: string }>;
// One page of new mail for the inbox: every message added since the cursor, on any label but those in NOT_A_MAIL_FACT. Nothing is capped: next_page_token continues the same history read, and
// history_id is the cursor once the last page is read. A cursor Google no longer knows is rebased; the sweep covers the gap.
export type MailFactItem = MailItem & Readonly<{ labels: readonly string[]; history_id: string }>;
export type MailStateItem = MailLabelChange & Readonly<{ history_id: string }>;
export type MailFactsPage = Readonly<{ state: 'page'; items: readonly MailFactItem[]; states: readonly MailStateItem[]; next_page_token: string | null; history_id: string }>
  | Readonly<{ state: 'rebased'; history_id: string }>;
// What changed on one calendar since a sync token, in no time window. A recurring series is one change, its exceptions are
// their own. An invalid token (410) is re-based from the window start, and that full read is returned as resync for the caller
// to compare with what it already holds; a first baseline returns no events. A baseline past the page cap gives up.
export type CalendarDeltaEvent = CalendarChange & Readonly<{ invite?: true; series?: true; waldo_block?: 'deep_work' | 'rest' }>;
export type CalendarDelta = Readonly<{ state: 'delta'; sync_token: string; events: readonly CalendarDeltaEvent[] }>
  | Readonly<{ state: 'rebased'; sync_token: string; resync?: readonly CalendarDeltaEvent[] }> | Readonly<{ state: 'capped' }>;
// A1: a thread-read message carries the decoded body; the list projection (MailItem) stays
// snippet-only so 'what is new' scans never pull bodies into a turn.
// body_source says what the body was read from; 'snippet' means only Gmail's preview rendered.
// artifact_scan carries HTML link targets for the verification-artifact relay only and is never shown.
// fullBodies is opt-in: it fetches parts Gmail holds by attachmentId and returns HTML link targets as
// artifact_scan, so a caller that only needs headers pays no extra fetches and a caller that does not strip
// artifact_scan never receives it. bodyChunks, with fullBodies, also returns the whole body, never cut, and
// attachment metadata, for a caller that prepares the whole body before showing it in chunks. A caller that does not ask keeps the 32,000-character body and no attachment
// names, so a Worker and a connector-proxy deploy in either order. messageId reads that one message.
export type ThreadRead = Readonly<{ fullBodies?: boolean; bodyChunks?: boolean; messageId?: string }>;
// part_id names the attachment for mailAttachment; an inline file with no name is listed under its type.
export type AttachmentMeta = Readonly<{ filename: string; mime_type: string; size: number; part_id?: string }>;
export type MailAttachment = Readonly<{ filename: string; mime_type: string; size: number; data_base64: string }>;
// to, cc and reply_to are bare addresses (no display names), so a reply or reply-all addresses exactly who is on the thread.
// body_full_chars is set only when the whole body was longer than BODY_CAP and was cut there (a caller without bodyChunks).
export type ThreadMessage = Readonly<{ id: string; from: string; subject: string; at: string; body: string; message_id?: string; references?: readonly string[]; to?: readonly string[]; cc?: readonly string[]; reply_to?: readonly string[]; body_source?: 'plain' | 'html' | 'snippet' | 'none'; artifact_scan?: string;
  body_full_chars?: number; attachments?: readonly AttachmentMeta[] }>;

// RFC 5322 address-list header to its addresses. Commas inside quotes, comments or angle brackets don't split; a
// backslash escapes the next character in a quote or comment; comments and a group's name ("Team:") are dropped;
// anything that isn't a plain address is left out, and a repeated address is kept once.
export const addressList = (header: string): string[] => {
  const tokens: string[] = [];
  let token = '', quoted = false, angled = false, comment = 0, escaped = false;
  for (const char of header) {
    if (escaped) { escaped = false; if (!comment) token += char; }
    else if (comment) { if (char === '\\') escaped = true; else if (char === '(') comment += 1; else if (char === ')') comment -= 1; }
    else if (quoted) { if (char === '\\') escaped = true; else if (char === '"') quoted = false; token += char; }
    else if (char === '"' && !angled) { quoted = true; token += char; }
    else if (char === '(') comment = 1;
    else if (!angled && (char === ',' || char === ';')) { tokens.push(token); token = ''; }
    else if (!angled && char === ':') token = '';
    else { if (char === '<') angled = true; else if (char === '>') angled = false; token += char; }
  }
  tokens.push(token);
  const seen = new Set<string>();
  return tokens.map((item) => (/<([^<>]*)>\s*$/.exec(item)?.[1] ?? item).trim()).filter((address) => {
    const key = address.toLowerCase();
    // The length check comes first: the pattern backtracks quadratically on a long dotted domain that fails at its end.
    if (address.length > 320 || !/^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:]+$/.test(address) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
export type DraftInput = Readonly<{ to: readonly string[]; cc?: readonly string[]; bcc?: readonly string[]; subject: string; body: string; threadId?: string; messageId?: string; inReplyTo?: string; references?: readonly string[] }>;

// Conservative wire Message-ID validation: never interpolate model/provider header text.
export const validMessageId = (value: unknown): value is string => typeof value === 'string' && value.length <= 900 && /^<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+>$/.test(value);
export type SentEvidence = Readonly<{ message_id: string; thread_id: string; rfc822_message_id: string; label_ids: readonly string[] }>;
export const verifiedSent = (value: unknown, messageId: string, threadId?: string): value is SentEvidence =>
  isObject(value) && typeof value.message_id === 'string' && !!value.message_id && typeof value.thread_id === 'string' && !!value.thread_id
  && value.rfc822_message_id === messageId && Array.isArray(value.label_ids) && value.label_ids.includes('SENT') && (!threadId || value.thread_id === threadId);
// The first check a Sent readback fails, for fixed-code hops. 'verified' only when verifiedSent holds and, given
// the id the send returned, the readback is that message. Gmail can rewrite the Message-ID of an API send, so
// for the id the send returned, a SENT copy in the intended thread is 'rfc822_rewritten': sent, under Gmail's header.
export type SentCheck = 'verified' | 'rfc822_rewritten' | 'not_found' | 'id_mismatch' | 'not_sent_label' | 'rfc822_mismatch' | 'thread_mismatch';
export const sentCheck = (value: unknown, messageId: string, threadId?: string, sentId?: string): SentCheck =>
  !isObject(value) || typeof value.message_id !== 'string' || !value.message_id || typeof value.thread_id !== 'string' || !value.thread_id ? 'not_found'
    : sentId !== undefined && value.message_id !== sentId ? 'id_mismatch'
      : !Array.isArray(value.label_ids) || !value.label_ids.includes('SENT') ? 'not_sent_label'
        : threadId && value.thread_id !== threadId ? 'thread_mismatch'
          : value.rfc822_message_id === messageId ? 'verified' : sentId !== undefined ? 'rfc822_rewritten' : 'rfc822_mismatch';
// Gmail checks a send before it goes out, so a token failure or a 400, 401, 403 or 429 answer means nothing
// was sent. A server error or a lost response can follow a send, so those stay unknown.
export const sendRefused = (error: unknown): boolean =>
  error instanceof GoogleTokenError || (error instanceof GoogleError && [400, 401, 403, 429].includes(error.status) && error.message !== 'intent_pending');

// Canonical MIME for the send rail: fixed header order, CRLF, no display names. The digest the
// owner approves binds these exact bytes; Message-ID (set by us) is the reconciliation handle
// when the send result is ambiguous (timeout after Gmail accepted).
export const buildMime = (input: DraftInput & { messageId?: string }): string => {
  if ((input.messageId && !validMessageId(input.messageId)) || (input.inReplyTo && !validMessageId(input.inReplyTo)) || input.references?.some(id => !validMessageId(id))) throw new Error('invalid MIME threading headers');
  const clean = (value: string) => value.replace(/[\r\n]+/g, ' ');
  const headers = [
    `To: ${clean(input.to.join(', '))}`,
    ...(input.cc?.length ? [`Cc: ${clean(input.cc.join(', '))}`] : []),
    ...(input.bcc?.length ? [`Bcc: ${clean(input.bcc.join(', '))}`] : []),
    `Subject: ${clean(input.subject)}`,
    ...(input.messageId ? [`Message-ID: ${input.messageId}`, 'MIME-Version: 1.0'] : []),
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references?.length ? [input.references.reduce((line, id) => {
      const last = line.split('\r\n').at(-1)!;
      return `${line}${last.length + id.length + 1 > 78 ? '\r\n\t' : ' '}${id}`;
    }, 'References:')] : []),
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${input.body}`;
};

export const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

export type TaskStatusFilter = 'todo' | 'in_progress' | 'done' | 'all';
export type TaskItem = Readonly<{ id: string; title: string; status: 'todo' | 'done'; due?: string; updated?: string; notes?: string; parent?: string; position?: string; completed?: string; web_view_link?: string; task_list_id?: string }>;
type GoogleTask = Readonly<{ id: string; title?: string; status: string; due?: string; updated?: string; notes?: string; parent?: string; position?: string; completed?: string; webViewLink?: string; etag?: string; deleted?: boolean; assignmentInfo?: Record<string, unknown> }>;
export type TaskListItem = Readonly<{ id: string; title: string; updated?: string; etag?: string }>;
export type CalendarListItem = Readonly<{ id: string; title: string; timezone?: string; access_role: 'freeBusyReader' | 'reader' | 'writer' | 'owner' | 'writerWithoutPrivateAccess'; primary: boolean; selected: boolean; hidden: boolean; etag?: string }>;
export type GoogleCollectionPage<T> = Readonly<{ items: readonly T[]; next_page_token: string | null; fetched_count: number; account: CalendarPage['account']; observed_at: string }>;
export type TasksPage = Readonly<{ tasks: readonly TaskItem[]; next_page_token: string | null; fetched_count: number; task_list_ids: readonly string[]; account: CalendarPage['account']; observed_at: string }>;

// Self-contained provider port types: this connector also executes directly in Deno.
// The runtime revalidates/projected receipts through the canonical contracts schemas.
export type GoogleTaskChanges = Readonly<{ title?: string; notes?: string | null; due_date?: string | null }>;
export type GoogleTaskResource = Readonly<{ id: string; task_list_id: string; title: string; status: 'todo' | 'done'; notes: string | null; due_date: string | null; etag: string; parent: string | null; deleted: boolean; assigned: boolean }>;
export type GoogleTaskPatch = GoogleTaskChanges & Readonly<{ status?: 'todo' | 'done' }>;

const validPageLimit = (value: number, max: number) => Number.isSafeInteger(value) && value >= 1 && value <= max;

// The edge imports this file, so the shape is checked here by hand; the tool checks it again against the contract.
export type GoogleContactEntry = Readonly<{ resource_name: string; name: string; emails: readonly string[]; phones: readonly string[]; organisation?: string }>;
export type ContactMatch = Readonly<{ name: string | null; emails: readonly string[]; source: 'contacts' | 'other_contacts' }>;
// One row per person, saved contacts first; a person already listed by an address is not repeated.
// One row per person as Google lists them, saved contacts first, with every address the person has. The Worker applies
// the contract's address check, keeps an address once across people, and cuts to three addresses and the limit, so an
// address the contract refuses never takes a place. A results field that is not a list is refused, never read as no match.
// The connector's fixed refusal of a malformed People answer; the edge passes it through, so the Worker can refuse it.
// A message id read that names no message in the thread: the same read fails the same way every time.
export const UNKNOWN_THREAD_MESSAGE = 'unknown message in thread';
export const PEOPLE_UNREADABLE = 'invalid People search response';
const contactMatches = (sources: readonly Readonly<{ source: ContactMatch['source']; results: unknown }>[]): readonly ContactMatch[] =>
  sources.flatMap(({ source, results }) => {
    if (results !== undefined && !Array.isArray(results)) throw new Error(PEOPLE_UNREADABLE);
    return (results ?? []).flatMap((result: unknown) => {
      const person = isObject(result) && isObject(result.person) ? result.person : {};
      const named = Array.isArray(person.names) ? person.names.find((entry) => isObject(entry) && typeof entry.displayName === 'string' && entry.displayName.trim()) : undefined;
      const emails = [...new Set((Array.isArray(person.emailAddresses) ? person.emailAddresses : [])
        .map((entry) => (isObject(entry) && typeof entry.value === 'string' ? entry.value.trim().toLowerCase() : ''))
        .filter((email) => email.includes('@') && email.length <= 320))];
      return emails.length ? [{ name: isObject(named) ? String(named.displayName).trim().slice(0, 200) : null, emails, source }] : [];
    });
  });
const validGoogleId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\r\n\0]/.test(value);
const validProviderToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 2048;
const optionalText = (value: unknown, max: number) => value === undefined || (typeof value === 'string' && value.length <= max);
const optionalInstant = (value: unknown) => value === undefined || validCalendarInstant(value);
const validTaskStatus = (value: string): value is TaskStatusFilter => ['todo', 'in_progress', 'done', 'all'].includes(value);
const collectionItems = (data: Record<string, unknown>, kind: string, limit: number, label: string): Record<string, unknown>[] => {
  if (!isObject(data) || data.kind !== kind || Object.hasOwn(data, 'error') || (data.items !== undefined && (!Array.isArray(data.items) || data.items.length > limit || !data.items.every(isObject))) || (data.nextPageToken !== undefined && !validProviderToken(data.nextPageToken))) throw new Error(`invalid ${label} page response`);
  return (data.items ?? []) as Record<string, unknown>[];
};
const validGoogleTask = (value: unknown): value is GoogleTask => isObject(value) && validGoogleId(value.id) && ['needsAction', 'completed'].includes(String(value.status)) && optionalText(value.title, 2000) && optionalText(value.notes, 100_000) && optionalText(value.parent, 1024) && optionalText(value.position, 1024) && optionalText(value.webViewLink, 2048) && optionalInstant(value.due) && optionalInstant(value.updated) && optionalInstant(value.completed);
const taskItem = (task: GoogleTask, taskListId: string): TaskItem => ({
  id: task.id, title: task.title ?? '(no title)', status: task.status === 'completed' ? 'done' : 'todo', task_list_id: taskListId,
  ...(task.due ? { due: task.due } : {}), ...(task.updated ? { updated: task.updated } : {}), ...(task.completed ? { completed: task.completed } : {}),
  ...(task.notes ? { notes: task.notes } : {}), ...(task.parent ? { parent: task.parent } : {}), ...(task.position ? { position: task.position } : {}), ...(task.webViewLink ? { web_view_link: task.webViewLink } : {}),
});

// Provider calendars are untrusted even when transport returned HTTP 200.
export const validFreeBusyCalendar = (row: unknown): row is FreeBusyResult['calendars'][string] => {
  const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  const instant = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
  if (!object(row) || !Array.isArray(row.busy)) return false;
  if (Object.hasOwn(row, 'errors') && (!Array.isArray(row.errors) || !row.errors.every(e => object(e) && typeof e.reason === 'string' && e.reason.length > 0 && (!Object.hasOwn(e,'domain') || typeof e.domain === 'string')))) return false;
  return row.busy.every(b => object(b) && instant(b.start) && instant(b.end) && Date.parse(b.start) < Date.parse(b.end));
};

export type FreeBusyResult=Readonly<{from:string;to:string;calendars:Readonly<Record<string,Readonly<{busy:readonly Readonly<{start:string;end:string}>[];errors?:readonly Readonly<{reason?:string}>[]}>>>}>;

export type CalendarPage = Readonly<{ events: readonly CalendarItem[]; next_page_token: string | null; fetched_count: number; account: Readonly<{connection_id: string | null; email: string | null}>; observed_at: string }>;
export type CalendarChangesPage = Readonly<{ events: readonly CalendarChange[]; next_page_token: string | null; fetched_count: number; calendar_id: string; account: CalendarPage['account']; observed_at: string }>;

// Drive metadata only (REST, drive.readonly or narrower). Exactly these fields cross the boundary: no body, description,
// snippet, owner or permission data. The runtime re-projects any reply to this shape.
export type DriveFileMeta = Readonly<{ id: string; name: string; mimeType: string; modifiedTime: string | null; webViewLink: string | null; size: string | null }>;
export type DriveFilePage = Readonly<{ files: readonly DriveFileMeta[]; nextPageToken: string | null; incompleteSearch: boolean }>;

export type GoogleClient = Readonly<{
  account?: CalendarPage['account'];
  driveListFiles?(input: Readonly<{ pageSize?: number; pageToken?: string }>): Promise<DriveFilePage>;
  driveSearchFiles?(input: Readonly<{ nameContains: string; pageSize?: number; pageToken?: string }>): Promise<DriveFilePage>;
  driveGetFileMetadata?(input: Readonly<{ fileId: string }>): Promise<DriveFileMeta>;
  driveReadFileContent?(input: import('./drive-rest.ts').DriveContentArgs): Promise<import('./drive-rest.ts').DriveFileContent>;
  driveDownloadFile?(input: import('./drive-rest.ts').DriveContentArgs): Promise<import('./drive-rest.ts').DriveDownloadedFile>;
  calendarPage?(calendarId: string, from: string, to: string, limit: number, includeDeclined: boolean, pageToken?: string): Promise<CalendarPage>;
  restBlocks?(calendarId: string, from: string, to: string): Promise<RestBlocks>;
  calendarListsPage?(limit: number, includeHidden: boolean, pageToken?: string): Promise<GoogleCollectionPage<CalendarListItem>>;
  taskListsPage?(limit: number, pageToken?: string): Promise<GoogleCollectionPage<TaskListItem>>;
  tasksPage?(taskListId: string, status: TaskStatusFilter, limit: number, pageToken?: string): Promise<TasksPage>;
  allTasksPage?(status: TaskStatusFilter, limit: number, pageToken?: string): Promise<TasksPage>;
  taskList?(taskListId: string): Promise<TaskListItem>;
  task?(taskListId: string, taskId: string): Promise<GoogleTaskResource>;
  // Write acknowledgements only. The approval executor stores their immutable identity
  // before independently reopening the task; acknowledgement is not completion evidence.
  createTask?(taskListId: string, changes: GoogleTaskChanges): Promise<GoogleTaskResource>;
  patchTask?(taskListId: string, taskId: string, changes: GoogleTaskPatch, etag: string): Promise<GoogleTaskResource>;
  freeBusy(from:string,to:string,calendarIds:readonly string[],timezone:string):Promise<FreeBusyResult>;
  events(from: string, to: string, limit: number, includeDeclined: boolean): Promise<readonly CalendarItem[]>;
  findDraftByMessageId?(messageId: string): Promise<Readonly<{ draft_id: string; message_id?: string }> | null>;
  draft(input: DraftInput): Promise<Readonly<{ draft_id: string; message_id?: string; thread_id?: string }>>;
  sendRaw(raw: string, threadId?: string): Promise<Readonly<{ message_id: string; thread_id?: string }>>;
  // sentId, the id messages.send returned, reads that message's metadata directly: a search can miss a message
  // sent moments ago. The answer is returned unchecked for sentCheck. A proxy that predates it searches.
  findSentByMessageId(messageId: string, threadId?: string, sentId?: string): Promise<boolean | SentEvidence | Readonly<{ message_id: string }>>;
  event(id: string, calendarId?: string): Promise<CalendarItem>;
  // made: mark the event as one Waldo created, the mark a standing grant reads back before it moves or removes the event.
  createEvent(input: Readonly<{ title: string; start: string; end: string; id?: string; operationMarker?: string; block?: CalendarBlock; made?: boolean; calendarId?: string; attendees?: readonly string[]; description?: string; location?: string; meet?: boolean; sendUpdates?: CalendarSendUpdates }>): Promise<CalendarItem>;
  moveEvent(id: string, start: string, end: string, etag?: string, operationMarker?: string, options?: CalendarMoveOptions): Promise<CalendarItem>;
  // With a marker, answers the cancelled version it left, which a restore is fenced on.
  cancelEvent(id: string, etag?: string, operationMarker?: string, options?: CalendarWriteOptions): Promise<CalendarItem | void>;
  // Puts a cancelled event back, only while it is still the version etag names.
  restoreEvent(id: string, etag: string, operationMarker?: string, options?: CalendarWriteOptions): Promise<CalendarItem>;
  changedEvents(since: number, from: number, to: number): Promise<readonly CalendarChange[]>;
  changedEventsPage?(calendarId: string, since: number, from: number, to: number, limit: number, pageToken?: string): Promise<CalendarChangesPage>;
  mailPage(query:string,limit:number,pageToken?:string):Promise<Readonly<{messages:readonly MailItem[];next_page_token:string|null;result_size_estimate:number|null}>>;
  newMail(since: number, limit: number): Promise<readonly MailItem[]>;
  // A null cursor starts from the mailbox's current history id.
  mailDelta?(startHistoryId: string | null, limit: number): Promise<MailDelta>;
  mailFactsPage?(startHistoryId: string, pageToken?: string): Promise<MailFactsPage>;
  calendarDelta?(calendarId: string, syncToken: string | null, from: number): Promise<CalendarDelta>;
  searchMail(query: string, limit: number): Promise<readonly MailItem[]>;
  readThread(threadId: string, limit: number): Promise<readonly ThreadMessage[]>;
  threadPage?(threadId: string, limit: number, cursor?: string, read?: ThreadRead): Promise<Readonly<{messages: readonly ThreadMessage[]; cursor: string | null}>>;
  // One file attached to one message, by its MIME part id (stable, unlike Gmail's attachmentId), whole.
  mailAttachment?(messageId: string, partId: string): Promise<MailAttachment>;
  searchContacts?(query: string, limit: number): Promise<readonly ContactMatch[]>;
  // The owner's saved Google contacts, a page at a time, for seeding People.
  contactsPage?(pageToken?: string): Promise<Readonly<{ contacts: readonly GoogleContactEntry[]; next: string | null }>>;
  tasks(status: TaskStatusFilter, limit: number): Promise<readonly TaskItem[]>;
}>;

// Single source for the connector-proxy allowlist: the runtime's vault client and the Supabase
// connector-proxy Edge Function both build from this list, so a method added to GoogleClient but
// missed here fails `satisfies` / the parity test instead of breaking live calls on Vault installs.
export const GOOGLE_METHODS = ['calendarPage','restBlocks','calendarListsPage','taskListsPage','tasksPage','allTasksPage','taskList','task','createTask','patchTask','mailPage','freeBusy', 'events', 'draft', 'findDraftByMessageId', 'sendRaw', 'findSentByMessageId', 'event', 'createEvent', 'moveEvent', 'cancelEvent', 'restoreEvent', 'changedEvents','changedEventsPage', 'newMail', 'mailDelta', 'mailFactsPage', 'calendarDelta', 'searchMail', 'readThread', 'threadPage', 'mailAttachment', 'tasks', 'driveListFiles', 'driveSearchFiles', 'driveGetFileMetadata','driveReadFileContent','driveDownloadFile','searchContacts','contactsPage'] as const satisfies readonly (keyof GoogleClient)[];
export type GoogleMethod = (typeof GOOGLE_METHODS)[number];

const b64urlBytes = (data: string): Uint8Array => Uint8Array.from(atob(data.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const b64urlDecode = (data: string): string => {
  const binary = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
};

// Continuation bodies are lowercase base32, not base64. The scribe decodes base64 views up to a fixed depth and refuses
// a payload with anything still encoded below it; a base64 body around a provider token that may itself be base64
// would spend that depth on our own wrapper and refuse the whole result page. Lowercase base32 is never read as base64,
// so the provider token keeps the full depth, and it stays shorter than hex inside the receipt length bounds.
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const cursorBody = (value: unknown): string => {
  let bits = 0, buffer = 0, out = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(value))) {
    buffer = (buffer << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; out += BASE32[(buffer >>> bits) & 31]; }
    buffer &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(buffer << (5 - bits)) & 31] : out;
};
const cursorValue = (body: string): unknown => {
  const bytes: number[] = [];
  let bits = 0, buffer = 0;
  for (const char of body) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error('invalid continuation body');
    buffer = ((buffer << 5) | index) & 0xfff; bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((buffer >>> bits) & 255); }
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bytes)));
};

// Thread bodies enter model context only through the E1 verification-artifact quarantine
// (tools/live/google.ts). BODY_CAP bounds callers that do not opt in to full bodies; read_thread opts in,
// takes the whole body, and shows it in chunks after preparing it.
const BODY_CAP = 32_000;
const ATTACHMENT_LIST_CAP = 50;
type GmailPayload = Readonly<{ partId?: string; mimeType?: string; filename?: string; body?: { data?: string; attachmentId?: string; size?: number }; parts?: GmailPayload[]; headers?: { name: string; value: string }[] }>;
type GmailFullMessage = Readonly<{ id?: string; threadId?: string; snippet?: string; internalDate?: string; payload?: GmailPayload }>;
const LINK_SCAN_CAP = 100;
// Artifact extraction backtracks across an unbroken run, so its cost grows with the square of a link's
// length. A longer target is left out of the scan, and of the Links list below, which runs the same
// extraction on each target.
const LINK_TARGET_MAX = 2_048;
// Rendering keeps an anchor's text and drops its target, so every target a reader could follow is listed
// after the body; which link matters is the model's call. Mail and image-only links are left out, a target
// past the extraction bound too, and so are verification artifacts, which go only to the relay.
const linkList = (anchors: readonly Readonly<{ target: string; label: string }>[]): string => {
  const listed: string[] = [];
  const seen = new Set<string>();
  for (const { target: raw, label } of anchors) {
    if (!label || raw.length > LINK_TARGET_MAX) continue; // fence: loop backstop (extraction cost grows with the square of a target's length)
    // A link that carries a username or a password is a credential and is never listed. The URL parser also drops the line
    // breaks and tabs an href can hide, so a listed target cannot span lines.
    let url: URL;
    try { url = new URL(raw); } catch { continue; }
    const target = url.href;
    if (url.username || url.password || target.length > LINK_TARGET_MAX || seen.has(target) || extractArtifacts(raw).artifacts.length || extractArtifacts(target).artifacts.length) continue;
    const text = label.trim();
    listed.push(text === target ? `- ${target}` : `- ${text}: ${target}`);
    seen.add(target);
  }
  return listed.length ? `\n\nLinks:\n${listed.join('\n')}` : '';
};
export const htmlText = (html: string): Readonly<{ text: string; links: readonly string[] }> => {
  const blocks = new Set(['p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'section', 'article', 'hr']);
  // Adjacent cells would otherwise run together ("Verification code482913"), hiding a code from extraction.
  const cells = new Set(['td', 'th']);
  let suppressed = 0;
  const chunks: string[] = [];
  const links: string[] = [];
  const anchors: { target: string; label: string }[] = [];
  let anchor: { target: string; text: string[] } | null = null;
  const mark = (separator: string) => { if (!suppressed) chunks.push(separator); };
  new Parser({
    onopentag(name, attributes) {
      if (name === 'script' || name === 'style') suppressed++;
      else if (blocks.has(name)) mark('\n');
      if (name === 'a' && /^https?:\/\//i.test(attributes.href ?? '') && attributes.href!.length <= LINK_TARGET_MAX && links.length < LINK_SCAN_CAP) links.push(attributes.href!);
      if (name === 'a') anchor = /^https?:\/\//i.test(attributes.href ?? '') ? { target: attributes.href!, text: [] } : null;
    },
    // A run of source whitespace, line breaks included, becomes one space. Preformatted text collapses too: its layout
    // is lost, its words are kept.
    ontext(text) { if (!suppressed) { chunks.push(text.replace(/\s+/g, ' ')); anchor?.text.push(text); } },
    onclosetag(name) {
      if (name === 'script' || name === 'style') suppressed = Math.max(0, suppressed - 1); else if (blocks.has(name)) mark('\n'); else if (cells.has(name)) mark(' ');
      if (name === 'a' && anchor) { if (anchors.length < LINK_SCAN_CAP) anchors.push({ target: anchor.target, label: anchor.text.join('').replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim() }); anchor = null; }
    },
  }, { decodeEntities: true }).end(html);
  // A block or row ends a line, a cell ends with a space.
  return { text: chunks.join('').replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : ' ')).trim() + linkList(anchors), links };
};
// A caller that does not ask for the whole body leaves a huge text part held by attachmentId to the snippet; one that
// does reads it whole, up to the largest message Gmail accepts.
const MAX_FETCHED_BODY_BYTES = 1_000_000;
const GMAIL_MESSAGE_MAX_BYTES = 36_000_000;
const attachedFile = (part: GmailPayload) => Boolean(part.filename) || (part.headers ?? []).some(h => h.name.toLowerCase() === 'content-disposition' && /^\s*attachment\b/i.test(h.value));
type RenderedBody = Readonly<{ text: string; source: 'plain' | 'html'; links: readonly string[] }>;
const mailAttachmentsOf = (payload: GmailPayload): AttachmentMeta[] => {
  const found: AttachmentMeta[] = [];
  const walk = (part: GmailPayload) => {
    if (attachedFile(part) && found.length < ATTACHMENT_LIST_CAP) found.push({ filename: (part.filename || part.mimeType || 'attachment').slice(0, 255), mime_type: (part.mimeType ?? 'application/octet-stream').slice(0, 255), size: Number.isSafeInteger(part.body?.size) ? part.body!.size! : 0, ...(part.partId ? { part_id: part.partId.slice(0, 64) } : {}) }); // fence: schema (attachment name and type fields)
    part.parts?.forEach(walk);
  };
  walk(payload);
  return found;
};
// RFC 2046 5.1.4: alternatives run from least to most faithful, so the last one that renders is the body.
// Any other multipart takes its first part that renders; attached files are never the body.
const renderedBody = async (part: GmailPayload, data: (part: GmailPayload) => Promise<string | null>): Promise<RenderedBody | null> => {
  if (attachedFile(part)) return null;
  if (part.mimeType === 'text/plain' || part.mimeType === 'text/html') {
    const raw = await data(part);
    if (raw === null) return null;
    const html = part.mimeType === 'text/html';
    const rendered = html ? htmlText(raw) : { text: raw.trim(), links: [] };
    return rendered.text ? { ...rendered, source: html ? 'html' : 'plain' } : null;
  }
  const children = part.parts ?? [];
  for (const child of part.mimeType === 'multipart/alternative' ? [...children].reverse() : children) {
    const body = await renderedBody(child, data);
    if (body) return body;
  }
  return null;
};

// Access tokens by grant, kept until five minutes before the expiry Google gave (an hour when it gave none), so one
// refresh serves every call on a grant meanwhile. Keyed by a hash of the refresh token: a reconnect is a new key, and
// another grant never gets this one's token. Calls that need a token at once share one refresh, and only the first
// caller's mint runs, so health is reported once. A failed refresh is not kept. A token Google refuses is dropped by its
// caller, who runs once more on a fresh one: a 401 on a cached token can be a token that went stale early, while a 401
// on a fresh one is the grant itself. The connector proxy holds one for its isolate; every other client holds its own.
export type AccessTokenCache = Readonly<{
  bearer(refreshToken: string, mint: () => Promise<Readonly<{ access_token: string; expires_in?: number }>>): Promise<Readonly<{ token: string; cached: boolean }>>;
  drop(refreshToken: string): Promise<void>;
}>;
const TOKEN_MARGIN_MS = 5 * 60_000;
export const accessTokenCache = (max = 500, now: () => number = Date.now): AccessTokenCache => {
  const held = new Map<string, Readonly<{ token: string; until: number }>>();
  const minting = new Map<string, Promise<string>>();
  return {
    async bearer(refreshToken, mint) {
      const key = await sha256Hex(refreshToken);
      const kept = held.get(key);
      if (kept && kept.until > now()) return { token: kept.token, cached: true };
      held.delete(key);
      let pending = minting.get(key);
      if (!pending) {
        pending = mint().then((result) => {
          const until = now() + (result.expires_in ?? 3600) * 1000 - TOKEN_MARGIN_MS;
          if (until > now()) {
            held.set(key, { token: result.access_token, until });
            for (const oldest of held.keys()) { if (held.size <= max) break; held.delete(oldest); }
          }
          return result.access_token;
        }).finally(() => { minting.delete(key); });
        minting.set(key, pending);
      }
      return { token: await pending, cached: false };
    },
    async drop(refreshToken) { held.delete(await sha256Hex(refreshToken)); },
  };
};

// A raw bearer for one piece of work (an MCP call, a Drive read) from the cache. If the work fails as refused, the token
// is dropped and, when it came from the cache, the work runs once more on a fresh one.
export const cachedGoogleBearer = async <T>(cache: AccessTokenCache, app: GoogleApp, refreshToken: string, fetcher: Fetch, work: (bearer: () => Promise<string>) => Promise<T>, refused: (error: unknown) => boolean): Promise<T> => {
  let cached = false;
  const bearer = async () => {
    const minted = await cache.bearer(refreshToken, () => token(app, { refresh_token: refreshToken, grant_type: 'refresh_token' }, fetcher));
    cached = minted.cached;
    return minted.token;
  };
  try { return await work(bearer); } catch (error) {
    if (!refused(error)) throw error;
    await cache.drop(refreshToken);
    if (!cached) throw error;
    return work(bearer);
  }
};

// Single-shot access-token mint for callers that need a raw bearer outside the proxy's cache (a calendar or Gmail watch,
// Google-auth MCP servers on a locally held grant). Same refresh path and health reporting as googleClient.
export async function googleAccessToken(app: GoogleApp, tokens: GoogleTokens, fetcher: Fetch = fetch, health?: (error: string) => void): Promise<string> {
  const result = await token(app, { refresh_token: tokens.refresh_token, grant_type: 'refresh_token' }, fetcher).catch((error: unknown) => {
    if (error instanceof GoogleTokenError && error.kind === 'auth') health?.(error.message);
    throw error;
  });
  health?.('');
  return result.access_token;
}

// A disconnect asks Google to revoke the grant, which removes every scope the owner gave Waldo's project. Its answer is
// one word: revoked, already_invalid (Google's invalid_token: the grant had lapsed, as a Testing-mode grant does after
// seven days, or was revoked elsewhere) or failed; the connector-proxy adds not_held when it holds no live secret. The
// token goes in the form body (RFC 7009), not in the query string Google's guide shows: a failed fetch quotes its URL.
// A disconnect waits on the answer, so one that does not come within the request bound is failed.
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_REVOKE_OUTCOMES = ['revoked', 'already_invalid', 'failed', 'not_held'] as const;
export type GoogleRevokeOutcome = typeof GOOGLE_REVOKE_OUTCOMES[number];
export const revokeGoogleGrant = async (fetcher: Fetch, token: string): Promise<Exclude<GoogleRevokeOutcome, 'not_held'>> => {
  if (!token) return 'failed';
  try {
    return await withRequestTimeout(async (signal) => {
      const response = await fetcher(GOOGLE_REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }).toString(), signal });
      if (response.status === 200) { void response.body?.cancel(); return 'revoked'; }
      const answer = await response.json().catch(() => null) as { error?: unknown } | null;
      return response.status === 400 && answer?.error === 'invalid_token' ? 'already_invalid' : 'failed';
    });
  } catch {
    return 'failed';
  }
};

// Only an invalid grant marks connection health; provider outages and client configuration do not require owner reconnect.
// calendarDetails adds an event's join link, attachments and attendee emails; ownerStatus adds owner_status.
// A Worker that predates a field parses calendar pages strictly and hashes every field into its prep digest,
// so the connector-proxy maps each only when the calling Worker asks (proxyClientOptions). The Worker's own
// clients default to on.
// wait is the pause before a read retries a 429; tests pass their own so no test sleeps.
// tokens is a cache shared across clients (the connector proxy's); without one a client keeps its own.
export type GoogleClientOptions = Readonly<{ calendarDetails?: boolean; ownerStatus?: boolean; wait?: (ms: number) => Promise<void>; tokens?: AccessTokenCache }>;
// Gmail refuses one user's requests past a few at once ("too many concurrent requests"), so a client keeps at most this many
// in flight however many items a page or thread fans out to. A read answered 429 waits and tries again up to
// GOOGLE_RETRIES_ON_429 times; a wait Google asks for beyond GOOGLE_MAX_WAIT_MS is not waited out. Writes are never retried
// here: their intent ledger owns their retries.
export const GOOGLE_CONCURRENCY = 4;
const GOOGLE_RETRIES_ON_429 = 2;
const GOOGLE_MAX_WAIT_MS = 4_000;
const backoffMs = (attempt: number, retryAfter: string | null): number => {
  const asked = retryAfter !== null && /^\d{1,6}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) * 1000 : null;
  return asked ?? Math.min(GOOGLE_MAX_WAIT_MS, 500 * 2 ** attempt + Math.floor(Math.random() * 250));
};
export const proxyClientOptions = (body: Readonly<{ calendar_details?: unknown; calendar_owner_status?: unknown }>): GoogleClientOptions =>
  ({ calendarDetails: body.calendar_details === true, ownerStatus: body.calendar_owner_status === true });
export function googleClient(app: GoogleApp, tokens: GoogleTokens, fetcher: Fetch = fetch, health?: (error: string) => void, account: CalendarPage['account'] = {connection_id: null, email: tokens.email ?? null}, options: GoogleClientOptions = {}): GoogleClient & Required<Pick<GoogleClient, 'calendarPage' | 'taskListsPage' | 'tasksPage' | 'allTasksPage' | 'changedEventsPage'>> {
  const item = (event: GoogleEvent): CalendarItem => toItem(event, options.calendarDetails ?? true, options.ownerStatus ?? true);
  const cache = options.tokens ?? accessTokenCache(1);
  const mint = () => token(app, { refresh_token: tokens.refresh_token, grant_type: 'refresh_token' }, fetcher).then((result) => {
    health?.('');
    return result;
  }, (error: unknown) => {
    if (error instanceof GoogleTokenError && error.kind === 'auth') health?.(error.message);
    throw error;
  });
  const bearer = () => cache.bearer(tokens.refresh_token, mint);
  // A finished call hands its slot straight to the next waiting one, so the count never drops below what is running.
  let active = 0;
  const queued: (() => void)[] = [];
  const slot = (): Promise<void> => active < GOOGLE_CONCURRENCY ? (active++, Promise.resolve()) : new Promise<void>((resolve) => { queued.push(resolve); });
  const release = () => { const next = queued.shift(); if (next) next(); else active--; };
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const call = async (url: string, init: RequestInit = {}) => {
    await slot();
    try {
      for (let attempt = 0, renewed = false; ;) {
        const access = await bearer();
        const response = await fetcher(url, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${access.token}` } });
        if (response.status === 401) {
          await cache.drop(tokens.refresh_token);
          // Google refuses a request before it acts on it, so a write is as safe to run again here as a read.
          if (access.cached && !renewed) { renewed = true; void response.body?.cancel(); continue; }
        }
        if (response.status === 429 && (init.method ?? 'GET') === 'GET' && attempt < GOOGLE_RETRIES_ON_429) {
          const pause = backoffMs(attempt++, response.headers.get('retry-after'));
          if (pause <= GOOGLE_MAX_WAIT_MS) { void response.body?.cancel(); await wait(pause); continue; }
        }
        const json = response.status === 204 ? {} : await response.json() as Record<string, unknown>;
        if (!response.ok) throw new GoogleError(response.status, `google ${response.status}: ${(json.error as { message?: string } | undefined)?.message ?? 'request failed'}`, googleErrorReason(json));
        return json;
      }
    } finally { release(); }
  };
  // A continuation is authority to resume this exact account/query, never to select another
  // resource. The grant signs it; reconnecting with another grant requires a fresh first page.
  const collectionCursor = async (kind: string, query: readonly unknown[]) => {
    const binding = JSON.stringify([kind, account, ...query]);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(tokens.refresh_token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = async (body: string) => [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${binding}.${body}`)))].map(b => b.toString(16).padStart(2, '0')).join('');
    return {
      async encode(value: unknown): Promise<string> {
        const body = cursorBody(value);
        const cursor = `${body}.${await signature(body)}`;
        if (cursor.length > 16_384) throw new Error(`invalid ${kind} continuation size`);
        return cursor;
      },
      async decode(cursor: string): Promise<unknown> {
        try {
          if (typeof cursor !== 'string' || !cursor || cursor.length > 16_384) throw new Error();
          const parts = cursor.split('.');
          if (parts.length !== 2) throw new Error();
          const expected = await signature(parts[0]!);
          let mismatch = expected.length ^ parts[1]!.length;
          for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ (parts[1]!.charCodeAt(i) || 0);
          if (mismatch) throw new Error();
          return cursorValue(parts[0]!);
        } catch { throw new Error(`invalid ${kind} cursor or query binding`); }
      },
    };
  };
  const providerCursor = async (kind: string, query: readonly unknown[], cursor?: string) => {
    const codec = await collectionCursor(kind, query);
    let token: string | undefined;
    if (cursor !== undefined) {
      const state = await codec.decode(cursor);
      if (!isObject(state) || Object.keys(state).length !== 2 || state.v !== 1 || !validProviderToken(state.token)) throw new Error(`invalid ${kind} cursor or query binding`);
      token = state.token;
    }
    return { token, next: (nextToken: string | undefined) => {
      if (token !== undefined && nextToken === token) throw new Error(`${kind} pagination made no progress`);
      return nextToken ? codec.encode({ v: 1, token: nextToken }) : Promise.resolve(null);
    } };
  };
  const taskListsPage = async (limit: number, pageToken?: string): Promise<GoogleCollectionPage<TaskListItem>> => {
    if (!validPageLimit(limit, 1000)) throw new Error('invalid task-list page request');
    const cursor = await providerCursor('task-list', [limit], pageToken);
    const url = new URL('https://tasks.googleapis.com/tasks/v1/users/@me/lists');
    url.search = new URLSearchParams({ maxResults: String(limit), ...(cursor.token ? { pageToken: cursor.token } : {}) }).toString();
    const data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) });
    const items = collectionItems(data, 'tasks#taskLists', limit, 'task-list');
    if (!items.every(item => isObject(item) && validGoogleId(item.id) && typeof item.title === 'string' && item.title.length <= 2000 && optionalInstant(item.updated) && optionalText(item.etag, 1024))) throw new Error('invalid task-list page response');
    return { items: items.map(item => ({ id: item.id as string, title: item.title as string, ...(item.updated ? { updated: item.updated as string } : {}), ...(item.etag ? { etag: item.etag as string } : {}) })), next_page_token: await cursor.next(data.nextPageToken as string | undefined), fetched_count: items.length, account, observed_at: new Date().toISOString() };
  };
  const calendarListsPage = async (limit: number, includeHidden: boolean, pageToken?: string): Promise<GoogleCollectionPage<CalendarListItem>> => {
    if (!validPageLimit(limit, 250) || typeof includeHidden !== 'boolean') throw new Error('invalid Calendar-list page request');
    const cursor = await providerCursor('Calendar-list', [limit, includeHidden], pageToken);
    const url = new URL('https://www.googleapis.com/calendar/v3/users/me/calendarList');
    url.search = new URLSearchParams({ maxResults: String(limit), showHidden: String(includeHidden), showDeleted: 'false', ...(cursor.token ? { pageToken: cursor.token } : {}) }).toString();
    const data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) });
    const items = collectionItems(data, 'calendar#calendarList', limit, 'Calendar-list');
    const roles = ['freeBusyReader', 'reader', 'writer', 'owner', 'writerWithoutPrivateAccess'];
    if (!items.every(item => validGoogleId(item.id) && typeof item.summary === 'string' && item.summary.length <= 2000 && roles.includes(String(item.accessRole)) && optionalText(item.timeZone, 128) && optionalText(item.etag, 1024) && [item.primary, item.selected, item.hidden].every(value => value === undefined || typeof value === 'boolean'))) throw new Error('invalid Calendar-list page response');
    return { items: items.map(item => ({ id: item.id as string, title: item.summary as string, access_role: item.accessRole as CalendarListItem['access_role'], primary: item.primary === true, selected: item.selected === true, hidden: item.hidden === true, ...(item.timeZone ? { timezone: item.timeZone as string } : {}), ...(item.etag ? { etag: item.etag as string } : {}) })), next_page_token: await cursor.next(data.nextPageToken as string | undefined), fetched_count: items.length, account, observed_at: new Date().toISOString() };
  };
  const tasksPage = async (taskListId: string, status: TaskStatusFilter, limit: number, pageToken?: string): Promise<TasksPage> => {
    if (!validGoogleId(taskListId) || !validTaskStatus(status) || !validPageLimit(limit, 100)) throw new Error('invalid Tasks page request');
    const cursor = await providerCursor('Tasks', [taskListId, status, limit], pageToken);
    const url = new URL(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks`);
    url.search = new URLSearchParams({ maxResults: String(limit), showDeleted: 'false', showAssigned: 'true', showHidden: status === 'done' || status === 'all' ? 'true' : 'false', showCompleted: status === 'done' || status === 'all' ? 'true' : 'false', ...(cursor.token ? { pageToken: cursor.token } : {}) }).toString();
    const data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) });
    const items = collectionItems(data, 'tasks#tasks', limit, 'Tasks');
    if (!items.every(validGoogleTask)) throw new Error('invalid Tasks page response');
    const want = status === 'done' ? 'completed' : 'needsAction';
    return { tasks: (items as GoogleTask[]).filter(task => status === 'all' || task.status === want).map(task => taskItem(task, taskListId)), next_page_token: await cursor.next(data.nextPageToken as string | undefined), fetched_count: items.length, task_list_ids: [taskListId], account, observed_at: new Date().toISOString() };
  };
  const allTasksPage = async (status: TaskStatusFilter, limit: number, pageToken?: string): Promise<TasksPage> => {
    if (!validTaskStatus(status) || !validPageLimit(limit, 100)) throw new Error('invalid all-list Tasks page request');
    const codec = await collectionCursor('all-list Tasks', [status, limit]);
    type State = { v: 1; list_id: string | null; list_token: string | null; task_token: string | null; lists_exhausted: boolean };
    let state: State = { v: 1, list_id: null, list_token: null, task_token: null, lists_exhausted: false };
    if (pageToken !== undefined) {
      const value = await codec.decode(pageToken);
      if (!isObject(value) || Object.keys(value).length !== 5 || value.v !== 1 || (value.list_id !== null && !validGoogleId(value.list_id)) || (value.list_token !== null && typeof value.list_token !== 'string') || (value.task_token !== null && typeof value.task_token !== 'string') || typeof value.lists_exhausted !== 'boolean' || (!value.list_id && value.task_token) || (!value.list_id && value.lists_exhausted)) throw new Error('invalid all-list Tasks cursor or query binding');
      state = value as State;
    }
    const tasks: TaskItem[] = [];
    const lists = new Set<string>();
    let fetched = 0;
    // Bound one tool invocation while retaining the next provider step. Even empty lists or
    // filtered completed pages cannot silently consume an unbounded request budget.
    for (let reads = 0; reads < 10 && tasks.length < limit; reads++) {
      if (state.list_id === null) {
        if (state.lists_exhausted) break;
        const page = await taskListsPage(1, state.list_token ?? undefined);
        state.list_token = page.next_page_token;
        state.lists_exhausted = page.next_page_token === null;
        state.list_id = page.items[0]?.id ?? null;
        if (state.list_id === null) continue;
      }
      lists.add(state.list_id);
      // A stable size keeps the inner provider cursor bound across separate invocations.
      const page = await tasksPage(state.list_id, status, limit, state.task_token ?? undefined);
      tasks.push(...page.tasks);
      fetched += page.fetched_count;
      state.task_token = page.next_page_token;
      if (page.next_page_token === null) state.list_id = null;
      // One provider task page may use the entire output allowance. Do not request another
      // list with a smaller size then replay its cursor at the original size after restart.
      if (tasks.length > 0) break;
    }
    return { tasks, fetched_count: fetched, task_list_ids: [...lists], next_page_token: state.list_id === null && state.lists_exhausted ? null : await codec.encode(state), account, observed_at: new Date().toISOString() };
  };
  const changedEventsPage = async (calendarId: string, since: number, from: number, to: number, limit: number, pageToken?: string): Promise<CalendarChangesPage> => {
    if (!validGoogleId(calendarId) || ![since, from, to].every(value => Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime())) || from >= to || !validPageLimit(limit, 50)) throw new Error('invalid Calendar changes page request');
    const cursor = await providerCursor('Calendar changes', [calendarId, since, from, to, limit], pageToken);
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
    url.search = new URLSearchParams({ updatedMin: new Date(since).toISOString(), timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: 'true', showDeleted: 'true', maxResults: String(limit), ...(cursor.token ? { pageToken: cursor.token } : {}) }).toString();
    const data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) });
    const items = collectionItems(data, 'calendar#events', limit, 'Calendar changes');
    if (!items.every(item => validCalendarEvent(item) && optionalInstant(item.updated) && optionalInstant(item.created))) throw new Error('invalid Calendar changes page response');
    return { events: (items as GoogleEvent[]).filter(event => event.status === 'cancelled' || event.attendees?.find(a => a.self)?.responseStatus !== 'declined').map(event => ({ ...item({ ...event, start: event.start ?? {}, end: event.end ?? {} }), status: event.status ?? 'confirmed', created: event.created ?? '' })), next_page_token: await cursor.next(data.nextPageToken as string | undefined), fetched_count: items.length, calendar_id: calendarId, account, observed_at: new Date().toISOString() };
  };
  const tasksUrl = (list: string, id?: string) => {
    if (!validGoogleId(list) || id !== undefined && !validGoogleId(id)) throw new Error('invalid Google task target');
    return `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list)}/tasks${id === undefined ? '' : `/${encodeURIComponent(id)}`}`;
  };
  const taskResource = (data: Record<string, unknown>, list: string, expectedId?: string): GoogleTaskResource => {
    if (data.kind !== 'tasks#task' || Object.hasOwn(data, 'error') || !validGoogleTask(data) || expectedId !== undefined && data.id !== expectedId || !optionalText(data.etag, 1024) || typeof data.etag !== 'string' || !data.etag || data.deleted !== undefined && typeof data.deleted !== 'boolean' || data.assignmentInfo !== undefined && !isObject(data.assignmentInfo)) throw new Error('invalid Google task response; provider outcome needs readback');
    return { id: data.id, task_list_id: list, title: data.title ?? '', status: data.status === 'completed' ? 'done' : 'todo', notes: data.notes || null, due_date: typeof data.due === 'string' ? data.due.slice(0, 10) : null, etag: data.etag, parent: data.parent ?? null, deleted: data.deleted ?? false, assigned: data.assignmentInfo !== undefined };
  };
  const taskBody = (patch: GoogleTaskPatch, clearCompletion = true) => {
    const { status, ...changes } = patch;
    const parsed = changes;
    if (Object.keys(parsed).some(key => !['title', 'notes', 'due_date'].includes(key)) || parsed.title !== undefined && (typeof parsed.title !== 'string' || !parsed.title.trim() || parsed.title.length > 1024) || parsed.notes !== undefined && parsed.notes !== null && (typeof parsed.notes !== 'string' || parsed.notes.length > 8192) || parsed.due_date !== undefined && parsed.due_date !== null && (typeof parsed.due_date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(parsed.due_date) || !Number.isFinite(Date.parse(parsed.due_date)) || new Date(parsed.due_date).toISOString().slice(0, 10) !== parsed.due_date)) throw new Error('invalid Google task changes');
    if (status !== undefined && status !== 'todo' && status !== 'done' || !Object.keys(parsed).length && status === undefined) throw new Error('invalid Google task changes');
    return { ...(parsed.title !== undefined ? { title: parsed.title } : {}), ...(parsed.notes !== undefined ? { notes: parsed.notes } : {}), ...(parsed.due_date !== undefined ? { due: parsed.due_date === null ? null : `${parsed.due_date}T00:00:00.000Z` } : {}), ...(status !== undefined ? { status: status === 'done' ? 'completed' : 'needsAction', ...(status === 'todo' && clearCompletion ? { completed: null } : {}) } : {}) };
  };
  const events = (calendarId = 'primary', id?: string, query: Readonly<Record<string, string | undefined>> = {}) => {
    if (!calendarId || calendarId.length > 254) throw new Error('invalid Calendar id');
    const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events${id === undefined ? '' : `/${encodeURIComponent(id)}`}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
    return url.toString();
  };
  const match = (etag?: string): Record<string, string> => (etag ? { 'if-match': etag } : {});
  const send = async (url: string, method: string, body: unknown, etag?: string) =>
    item(await call(url, { method, headers: { 'content-type': 'application/json', ...match(etag) }, body: JSON.stringify(body) }) as unknown as GoogleEvent);
  const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
  const listIds = async (q: string, limit: number): Promise<readonly string[]> => {
    const list = new URL(GMAIL);
    list.search = new URLSearchParams({ q, maxResults: String(limit) }).toString();
    const { messages = [] } = await call(list.toString()) as { messages?: { id: string }[] };
    return messages.map((message) => message.id);
  };
  const mailItems = (ids: readonly string[]): Promise<readonly MailItem[]> => Promise.all(ids.map(async (id) => {
    const message = await call(`${GMAIL}/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject`) as { threadId?: string; snippet?: string; internalDate?: string; labelIds?: unknown; payload?: { headers?: { name: string; value: string }[] } };
    const header = (name: string) => message.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
    const labels = Array.isArray(message.labelIds) ? message.labelIds.filter((label): label is string => typeof label === 'string' && label.length <= 256) : [];
    const to = header('To'), cc = header('Cc');
    return { id, thread_id: message.threadId ?? '', from: header('From'), ...(to ? { to } : {}), ...(cc ? { cc } : {}), subject: header('Subject'), snippet: message.snippet ?? '', at: new Date(Number(message.internalDate ?? 0)).toISOString(), ...(labels.length ? { labels } : {}) };
  }));
  const threadPage = async (threadId: string, limit: number, cursor?: string, read?: ThreadRead): Promise<Readonly<{messages:readonly ThreadMessage[];cursor:string|null}>> => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('invalid thread page limit');
      const json = await call(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=full`) as { id?:string; messages?: GmailFullMessage[] };
      if (!json || !Array.isArray(json.messages) || (json.id !== undefined && json.id !== threadId) || json.messages.some(m => !m || typeof m.id !== 'string' || !m.id || m.threadId !== undefined && m.threadId !== threadId)) throw new Error('invalid Gmail thread response');
      const ids = json.messages.map(message => message.id);
      const binding = await sha256Hex(JSON.stringify([account, threadId, ids]));
      let offset = 0;
      if (cursor) {
        try {
          const decoded = JSON.parse(b64urlDecode(cursor)) as {binding: string; offset: number};
          if (decoded.binding !== binding || !Number.isSafeInteger(decoded.offset) || decoded.offset < 1 || decoded.offset >= ids.length) throw new Error();
          offset = decoded.offset;
        } catch { throw new Error('invalid thread cursor or thread changed; read the first page again'); }
      }
      const partData = (messageId: string) => async (part: GmailPayload): Promise<string | null> => {
        if (part.body?.data) return b64urlDecode(part.body.data);
        const attachment = part.body?.attachmentId;
        if (!read?.fullBodies || !attachment || (part.body?.size ?? 0) > (read.bodyChunks ? GMAIL_MESSAGE_MAX_BYTES : MAX_FETCHED_BODY_BYTES)) return null;
        try {
          const { data } = await call(`${GMAIL}/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachment)}`) as { data?: unknown };
          return typeof data === 'string' ? b64urlDecode(data) : null;
        } catch (error) {
          // A refused part falls back like an empty one; body_source then says only the snippet was read.
          if (error instanceof GoogleError) return null;
          throw error;
        }
      };
      const chosen = read?.messageId === undefined ? json.messages.slice(offset, offset + limit) : json.messages.filter(message => message.id === read.messageId);
      if (read?.messageId !== undefined && chosen.length === 0) throw new Error(UNKNOWN_THREAD_MESSAGE);
      const messages = await Promise.all(chosen.map(async message => {
        const header = (name: string) => message.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
        const messageIds = message.payload?.headers?.filter(h => h.name.toLowerCase() === 'message-id') ?? [];
        const messageId = messageIds.length === 1 ? messageIds[0]!.value.trim() : '';
        const references = (message.payload?.headers?.filter(h => h.name.toLowerCase() === 'references').map(h => h.value).join(' ') ?? '').trim().split(/\s+/).filter(Boolean);
        const rendered = message.payload ? await renderedBody(message.payload, partData(message.id!)) : null;
        const snippet = message.snippet ?? '';
        const chunked = read?.fullBodies === true && read.bodyChunks === true;
        const cap = chunked ? Number.POSITIVE_INFINITY : BODY_CAP;
        const attachments = chunked && message.payload ? mailAttachmentsOf(message.payload) : [];
        const body: Pick<ThreadMessage, 'body' | 'body_source' | 'artifact_scan' | 'body_full_chars' | 'attachments'> = {
          ...(rendered
            ? { body: rendered.text.slice(0, cap), body_source: rendered.source, ...(read?.fullBodies && rendered.links.length ? { artifact_scan: rendered.links.join('\n') } : {}), ...(chunked && rendered.text.length > cap ? { body_full_chars: rendered.text.length } : {}) }
            : { body: snippet.slice(0, cap), body_source: snippet.trim() ? 'snippet' : 'none' }),
          ...(attachments.length ? { attachments } : {}),
        };
        const [to, cc, replyTo] = ['To', 'Cc', 'Reply-To'].map((name) => addressList(header(name)));
        return { ...(validMessageId(messageId) ? {message_id:messageId} : {}), ...(references.length ? {references} : {}), to: to!, cc: cc!, ...(replyTo!.length ? { reply_to: replyTo! } : {}), id: message.id ?? '', from: header('From'), subject: header('Subject'), at: new Date(Number(message.internalDate ?? 0)).toISOString(), ...body };
      }));
      if (read?.messageId !== undefined) return {messages, cursor: null};
      const next = offset + messages.length;
      return {messages, cursor: next < ids.length ? b64url(new TextEncoder().encode(JSON.stringify({binding,offset:next}))) : null};
  };
  return {
    account,
    calendarListsPage, taskListsPage, tasksPage, allTasksPage, changedEventsPage,
    async taskList(taskListId) {
      if (!validGoogleId(taskListId)) throw new Error('invalid Google task list target');
      const value = await call(`https://tasks.googleapis.com/tasks/v1/users/@me/lists/${encodeURIComponent(taskListId)}`, { signal: AbortSignal.timeout(30_000) });
      if (value.kind !== 'tasks#taskList' || value.id !== taskListId || typeof value.title !== 'string' || value.title.length > 2000 || typeof value.etag !== 'string' || !value.etag || value.etag.length > 1024 || Object.hasOwn(value, 'error')) throw new Error('invalid Google task list readback');
      return { id: taskListId, title: value.title, etag: value.etag };
    },
    async task(taskListId, taskId) { return taskResource(await call(tasksUrl(taskListId, taskId), { signal: AbortSignal.timeout(30_000) }), taskListId, taskId); },
    async createTask(taskListId, changes) {
      if (!changes.title) throw new Error('Google task creation requires a title');
      const value = await call(tasksUrl(taskListId), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(taskBody({ ...changes, status: 'todo' }, false)), signal: AbortSignal.timeout(30_000) });
      return taskResource(value, taskListId);
    },
    async patchTask(taskListId, taskId, changes, etag) {
      if (typeof etag !== 'string' || !etag || etag.length > 1024 || /[\r\n\0]/.test(etag)) throw new Error('Google task update requires a valid observed version');
      return taskResource(await call(tasksUrl(taskListId, taskId), { method: 'PATCH', headers: { 'content-type': 'application/json', 'if-match': etag }, body: JSON.stringify(taskBody(changes)), signal: AbortSignal.timeout(30_000) }), taskListId, taskId);
    },
    freeBusy:async(from,to,calendarIds,timezone)=>{
      if(![from,to].every(s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s)&&Number.isFinite(Date.parse(s)))||Date.parse(from)>=Date.parse(to)||!Array.isArray(calendarIds)||!calendarIds.length||calendarIds.length>50||calendarIds.some(id=>typeof id!=='string'||!id.trim()||id.length>256)||new Set(calendarIds).size!==calendarIds.length)throw new Error('invalid freebusy request');
      const data=await call('https://www.googleapis.com/calendar/v3/freeBusy',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({timeMin:from,timeMax:to,timeZone:timezone,calendarExpansionMax:50,items:calendarIds.map(id=>({id}))})});
      const result=data as {timeMin?:string;timeMax?:string;calendars?:FreeBusyResult['calendars']};
      if(!result||typeof result!=='object'||!result.calendars||typeof result.calendars!=='object'||Array.isArray(result.calendars)||!Object.values(result.calendars).every(validFreeBusyCalendar)||Date.parse(result.timeMin??'')!==Date.parse(from)||Date.parse(result.timeMax??'')!==Date.parse(to))throw new Error('freebusy coverage differs');
      return {from:result.timeMin!,to:result.timeMax!,calendars:result.calendars};
    },
    event: async (id, calendarId) => {
      const value = await call(events(calendarId, id));
      if (!validCalendarEvent(value) || value.id !== id) throw new Error('invalid Calendar event response');
      return item(value);
    },
    // Preserve the provider's notification defaults; recovery markers do not authorize silent guest updates.
    // A Meet request is keyed to the event id, so a retried create cannot ask for a second link.
    createEvent: async ({ title, start, end, id, operationMarker, block, made, calendarId, attendees, description, location, meet, sendUpdates }) => send(
      events(calendarId, undefined, { sendUpdates, conferenceDataVersion: meet ? '1' : undefined }), 'POST', {
        ...(id ? { id } : {}), summary: title, ...calendarTimes(start, end), ...calendarTags(operationMarker, block, made),
        ...(description ? { description } : {}), ...(location ? { location } : {}), ...(attendees?.length ? { attendees: attendees.map((email) => ({ email })) } : {}),
        ...(meet ? { conferenceData: { createRequest: { requestId: id ?? operationMarker ?? crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}),
      }),
    moveEvent: async (id, start, end, etag, operationMarker, options) => send(events(options?.calendarId, id, { sendUpdates: options?.sendUpdates }), 'PATCH', { ...(options?.title ? { summary: options.title } : {}), ...(options?.description !== undefined ? { description: options.description } : {}), ...calendarTimes(start, end), ...calendarMarker(operationMarker) }, etag),
    async cancelEvent(id, etag, operationMarker, options) {
      const url = events(options?.calendarId, id, { sendUpdates: options?.sendUpdates });
      // Put cancellation and its marker in one version-fenced mutation. A missing tombstone
      // marker later is ambiguous, even if a provider returns 404 or a bare cancelled event.
      if (operationMarker) return send(url, 'PATCH', { status: 'cancelled', ...calendarMarker(operationMarker) }, etag);
      await call(url, { method: 'DELETE', headers: match(etag) });
    },
    restoreEvent: async (id, etag, operationMarker, options) => send(events(options?.calendarId, id, { sendUpdates: options?.sendUpdates }), 'PATCH', { status: 'confirmed', ...calendarMarker(operationMarker) }, etag),
    async contactsPage(pageToken) {
      if (pageToken !== undefined && !validProviderToken(pageToken)) throw new Error('invalid contacts page request');
      const url = `https://people.googleapis.com/v1/people/me/connections?${new URLSearchParams({ personFields: 'names,emailAddresses,phoneNumbers,organizations', pageSize: '200', ...(pageToken ? { pageToken } : {}) })}`;
      const data = await call(url, { signal: AbortSignal.timeout(15_000) }) as { connections?: unknown; nextPageToken?: unknown };
      const values = (list: unknown, key: string) => Array.isArray(list) ? list.flatMap(entry => entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>)[key] === 'string' ? [String((entry as Record<string, unknown>)[key])] : []) : [];
      const contacts = (Array.isArray(data.connections) ? data.connections : []).flatMap((person: Record<string, unknown>) => {
        if (!person || typeof person.resourceName !== 'string') return [];
        const name = values(person.names, 'displayName')[0] ?? '';
        const emails = values(person.emailAddresses, 'value').slice(0, 10), phones = values(person.phoneNumbers, 'value').slice(0, 10);
        if (!name && !emails.length) return [];
        const organisation = values(person.organizations, 'name')[0];
        return [{ resource_name: person.resourceName, name: name || emails[0]!, emails, phones, ...(organisation ? { organisation } : {}) }];
      });
      return { contacts, next: validProviderToken(data.nextPageToken) ? data.nextPageToken as string : null };
    },
    async searchContacts(query, limit) {
      if (typeof query !== 'string' || !query || query.length > 100 || !validPageLimit(limit, 10)) throw new Error('invalid contacts search');
      // Google asks for an empty-query request before each search so the contact cache is current.
      const search = async (path: string) => {
        const url = (text: string) => `https://people.googleapis.com/v1/${path}?${new URLSearchParams({ query: text, readMask: 'names,emailAddresses', pageSize: String(limit) })}`;
        await call(url(''), { signal: AbortSignal.timeout(15_000) });
        return (await call(url(query), { signal: AbortSignal.timeout(15_000) })).results;
      };
      const [saved, other] = await Promise.all([search('people:searchContacts'), search('otherContacts:search')]);
      return contactMatches([{ source: 'contacts', results: saved }, { source: 'other_contacts', results: other }]);
    },
    async calendarPage(calendarId, from, to, limit, includeDeclined, pageToken) {
      if (typeof calendarId !== 'string' || !calendarId.trim() || calendarId.length > 254 || ![from,to].every(v => validCalendarInstant(v)) || Date.parse(from) >= Date.parse(to) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || typeof includeDeclined !== 'boolean' || (pageToken !== undefined && (typeof pageToken !== 'string' || !pageToken || pageToken.length > 4096))) throw new Error('invalid Calendar page request');
      const binding = JSON.stringify([account.connection_id, calendarId, from, to, limit, includeDeclined]);
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(tokens.refresh_token), {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
      const signature = async (payload: string) => [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${binding}.${payload}`)))].map(b => b.toString(16).padStart(2,'0')).join('');
      let providerToken: string | undefined;
      if (pageToken !== undefined) {
        try {
          const parts = pageToken.split('.');
          if (parts.length !== 2) throw new Error();
          const expected = await signature(parts[0]!);
          let mismatch = expected.length ^ parts[1]!.length;
          for (let i=0;i<expected.length;i++) mismatch |= expected.charCodeAt(i) ^ (parts[1]!.charCodeAt(i)||0);
          if (mismatch) throw new Error();
          const cursor = cursorValue(parts[0]!) as {v?:unknown;token?:unknown};
          if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor) || Object.keys(cursor).length !== 2 || cursor.v !== 1 || typeof cursor.token !== 'string' || !cursor.token || cursor.token.length > 2048) throw new Error();
          providerToken = cursor.token;
        } catch { throw new Error('invalid Calendar cursor or query binding'); }
      }
      const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
      url.search = new URLSearchParams({timeMin:from,timeMax:to,singleEvents:'true',orderBy:'startTime',maxResults:String(limit),...(providerToken?{pageToken:providerToken}:{})}).toString();
      const data = await call(url.toString(), {signal:AbortSignal.timeout(30_000)});
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.kind !== 'calendar#events' || Object.hasOwn(data, 'error') || (data.items !== undefined && !Array.isArray(data.items)) || (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || !data.nextPageToken || data.nextPageToken.length > 2048))) throw new Error('invalid Calendar page response');
      const items = (data.items ?? []) as GoogleEvent[];
      if (items.length > limit || !items.every(validCalendarEvent)) throw new Error('invalid Calendar page response');
      let continuation: string | null = null;
      if (data.nextPageToken) {
        if (data.nextPageToken === providerToken) throw new Error('Calendar pagination made no progress');
        const payload = cursorBody({v:1,token:data.nextPageToken});
        continuation = `${payload}.${await signature(payload)}`;
      }
      return {events: items.filter(e => e.status !== 'cancelled').filter(e => includeDeclined || e.attendees?.find(a => a.self)?.responseStatus !== 'declined').map(item).map(e=>({...e,title:e.title.slice(0,2000),...(e.location?{location:e.location.slice(0,2000)}:{})})), next_page_token: continuation, fetched_count: items.length, account, observed_at: new Date().toISOString()};
    },
    // One query finds the calendar's rest blocks by their private kind; only their own windows are read again, for the
    // other events that keep that time busy (free, declined and cancelled ones do not). Every listing is read to its last
    // page, so the answer is never partial.
    async restBlocks(calendarId, from, to) {
      if (typeof calendarId !== 'string' || !calendarId.trim() || calendarId.length > 254 || ![from, to].every(v => validCalendarInstant(v)) || Date.parse(from) >= Date.parse(to)) throw new Error('invalid Calendar block request');
      const listed = async (query: Readonly<Record<string, string>>): Promise<GoogleEvent[]> => {
        const events: GoogleEvent[] = [];
        let pageToken: string | undefined;
        do {
          const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
          url.search = new URLSearchParams({ singleEvents: 'true', maxResults: String(REST_LISTING_PAGE), ...query, ...(pageToken ? { pageToken } : {}) }).toString();
          const data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) });
          if (data.kind !== 'calendar#events' || (data.items !== undefined && !Array.isArray(data.items)) || !((data.items ?? []) as unknown[]).every(validCalendarEvent)) throw new Error('invalid Calendar page response');
          if (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || data.nextPageToken === pageToken)) throw new Error('Calendar pagination made no progress');
          events.push(...((data.items ?? []) as GoogleEvent[]).filter(event => event.status !== 'cancelled'));
          pageToken = data.nextPageToken as string | undefined;
        } while (pageToken);
        return events;
      };
      const found = (await listed({ timeMin: from, timeMax: to, privateExtendedProperty: 'waldoBlock=rest' }))
        .filter(event => event.extendedProperties?.private?.waldoBlock === 'rest' && event.start?.dateTime !== undefined && event.end?.dateTime !== undefined);
      const blocks = found.map(event => ({ start: event.start.dateTime!, end: event.end.dateTime! }));
      const windows: [number, number][] = [];
      for (const [start, end] of blocks.map(block => [Date.parse(block.start), Date.parse(block.end)] as const).sort((a, b) => a[0] - b[0])) {
        const last = windows.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else windows.push([start, end]);
      }
      const ids = new Set(found.map(event => event.id));
      const others: { start: string; end: string; all_day: boolean }[] = [];
      for (const [start, end] of windows) {
        for (const event of await listed({ timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString() })) {
          if (ids.has(event.id) || event.transparency === 'transparent' || event.attendees?.find(a => a.self)?.responseStatus === 'declined') continue;
          others.push({ start: event.start.dateTime ?? event.start.date!, end: event.end.dateTime ?? event.end.date!, all_day: event.start.dateTime === undefined });
        }
      }
      return { blocks, others };
    },
    async events(from, to, limit, includeDeclined) {
      const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
      url.search = new URLSearchParams({ timeMin: from, timeMax: to, singleEvents: 'true', orderBy: 'startTime', maxResults: String(limit) }).toString();
      const json = await call(url.toString()) as { items?: GoogleEvent[] };
      return (json.items ?? [])
        .filter((event) => event.status !== 'cancelled')
        .filter((event) => includeDeclined || event.attendees?.find((a) => a.self)?.responseStatus !== 'declined')
        .map(item);
    },
    async changedEvents(since, from, to) {
      const changes: CalendarChange[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let pages = 0; pages < 100; pages++) {
        const page = await changedEventsPage('primary', since, from, to, 50, cursor);
        changes.push(...page.events);
        if (!page.next_page_token) return changes;
        if (seen.has(page.next_page_token)) throw new Error('Calendar change pagination made no progress; use the resumable page adapter');
        seen.add(page.next_page_token);
        cursor = page.next_page_token;
      }
      throw new Error('Calendar change collection needs continuation; use the resumable page adapter');
    },
    async mailPage(query,limit,pageToken) {
      if(typeof query!=='string'||!query.trim()||!Number.isSafeInteger(limit)||limit<1||limit>500||(pageToken!==undefined&&(typeof pageToken!=='string'||!pageToken)))throw new Error('invalid Gmail page request');
      const url=new URL(GMAIL);url.search=new URLSearchParams({q:query,maxResults:String(limit),...(pageToken?{pageToken}:{})}).toString();
      const data=await call(url.toString()) as {messages?:{id:string}[];nextPageToken?:string;resultSizeEstimate?:number};
      if(!data||typeof data!=='object'||Array.isArray(data)||(data.messages!==undefined&&(!Array.isArray(data.messages)||data.messages.some(m=>!m||typeof m.id!=='string'||!m.id)))||(data.nextPageToken!==undefined&&(typeof data.nextPageToken!=='string'||!data.nextPageToken))||(data.resultSizeEstimate!==undefined&&(!Number.isSafeInteger(data.resultSizeEstimate)||data.resultSizeEstimate<0)))throw new Error('invalid Gmail page response');
      return {messages:await mailItems((data.messages??[]).map(m=>m.id)),next_page_token:data.nextPageToken??null,result_size_estimate:data.resultSizeEstimate??null};
    },
    async newMail(since, limit) {
      return mailItems(await listIds(`in:inbox -in:spam -in:trash after:${Math.floor(since / 1000)}`, limit));
    },
    async mailDelta(startHistoryId, limit) {
      if ((startHistoryId !== null && !/^\d{1,30}$/.test(startHistoryId)) || !validPageLimit(limit, 50)) throw new Error('invalid Gmail history request');
      const rebase = async (): Promise<MailDelta> => {
        const profile = await call('https://gmail.googleapis.com/gmail/v1/users/me/profile', { signal: AbortSignal.timeout(30_000) });
        if (typeof profile.historyId !== 'string' || !/^\d{1,30}$/.test(profile.historyId)) throw new Error('invalid Gmail profile response');
        return { state: 'rebased', history_id: profile.historyId };
      };
      if (startHistoryId === null) return rebase();
      const records: GmailHistoryRecord[] = [];
      let historyId = '', pageToken: string | undefined;
      for (let page = 0; ; page += 1) {
        const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/history');
        url.search = new URLSearchParams([['startHistoryId', startHistoryId], ['maxResults', '100'], ...DELTA_HISTORY_TYPES.map((type): [string, string] => ['historyTypes', type]), ...(pageToken ? [['pageToken', pageToken] as [string, string]] : [])]).toString();
        let data: Record<string, unknown>;
        try { data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) }); } catch (error) {
          if (!(error instanceof GoogleError) || error.status !== 404 || page > 0) throw error;
          return rebase();
        }
        if (typeof data.historyId !== 'string' || !/^\d{1,30}$/.test(data.historyId) || (data.history !== undefined && (!Array.isArray(data.history) || !data.history.every(validHistoryRecord))) || (data.nextPageToken !== undefined && !validProviderToken(data.nextPageToken))) throw new Error('invalid Gmail history response');
        records.push(...(data.history ?? []) as GmailHistoryRecord[]);
        historyId = data.historyId;
        pageToken = data.nextPageToken as string | undefined;
        if (!pageToken) break;
        // Each page carries the mailbox's current history id, not the last record's: past the cap, moving there would skip
        // the records not read, so the caller reads that gap the older way instead.
        if (page + 1 >= MAIL_DELTA_PAGES) return { state: 'capped', history_id: historyId };
      }
      const { added, labels } = historyChanges(records);
      const opened = added.slice(-limit);
      return { state: 'delta', history_id: historyId, added: await mailItems(opened.map(entry => entry.id)), labels, left_out: added.length - opened.length };
    },
    async mailFactsPage(startHistoryId, pageToken) {
      if (!/^\d{1,30}$/.test(startHistoryId) || (pageToken !== undefined && !validProviderToken(pageToken))) throw new Error('invalid Gmail history request');
      const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/history');
      url.search = new URLSearchParams([['startHistoryId', startHistoryId], ['maxResults', '100'], ...DELTA_HISTORY_TYPES.map((type): [string, string] => ['historyTypes', type]), ...(pageToken ? [['pageToken', pageToken] as [string, string]] : [])]).toString();
      let data: Record<string, unknown>;
      try { data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) }); } catch (error) {
        if (!(error instanceof GoogleError) || error.status !== 404 || pageToken) throw error;
        const profile = await call('https://gmail.googleapis.com/gmail/v1/users/me/profile', { signal: AbortSignal.timeout(30_000) });
        if (typeof profile.historyId !== 'string' || !/^\d{1,30}$/.test(profile.historyId)) throw new Error('invalid Gmail profile response');
        return { state: 'rebased', history_id: profile.historyId };
      }
      if (typeof data.historyId !== 'string' || !/^\d{1,30}$/.test(data.historyId) || (data.history !== undefined && (!Array.isArray(data.history) || !data.history.every(validHistoryRecord))) || (data.nextPageToken !== undefined && !validProviderToken(data.nextPageToken))) throw new Error('invalid Gmail history response');
      const added = newMailOf((data.history ?? []) as GmailHistoryRecord[]);
      // Ten metadata reads at a time, so one page stays well inside Gmail's per-user rate. A message deleted since its
      // history record answers 404: there is nothing to keep, so it is skipped rather than failing the page.
      const items: MailFactItem[] = [];
      for (let i = 0; i < added.length; i += 10) items.push(...(await Promise.all(added.slice(i, i + 10).map(async ({ message, history_id }): Promise<MailFactItem | null> => {
        let found: { threadId?: string; snippet?: string; internalDate?: string; labelIds?: unknown; payload?: { headers?: { name: string; value: string }[] } };
        try { found = await call(`${GMAIL}/${message.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`) as typeof found; } catch (error) {
          if (error instanceof GoogleError && error.status === 404) return null;
          throw error;
        }
        const header = (name: string) => found.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
        const labels = Array.isArray(found.labelIds) ? found.labelIds.filter((label): label is string => typeof label === 'string') : [...(message.labelIds ?? [])];
        return { id: message.id, thread_id: found.threadId ?? message.threadId, from: header('From'), subject: header('Subject'), snippet: found.snippet ?? '', at: new Date(Number(found.internalDate ?? 0)).toISOString(), labels, history_id };
      }))).filter((item): item is MailFactItem => item !== null));
      // A message moved to spam or trash between the history record and this read is left out too.
      return { state: 'page', items: items.filter(item => !item.labels.some(label => NOT_A_MAIL_FACT.includes(label))), states: mailStatesOf((data.history ?? []) as HistoryRecordWithId[]), next_page_token: (data.nextPageToken as string | undefined) ?? null, history_id: data.historyId };
    },
    async calendarDelta(calendarId, syncToken, from) {
      if (!validGoogleId(calendarId) || (syncToken !== null && !validProviderToken(syncToken)) || !Number.isSafeInteger(from)) throw new Error('invalid Calendar delta request');
      const read = async (token: string | null): Promise<Readonly<{ events: GoogleEvent[]; syncToken: string }> | null> => {
        const events: GoogleEvent[] = [];
        let pageToken: string | undefined;
        for (let page = 0; page < CALENDAR_DELTA_PAGES; page += 1) {
          const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
          url.search = new URLSearchParams({ showDeleted: 'true', singleEvents: 'false', maxResults: '250', ...(token ? { syncToken: token } : { timeMin: new Date(from).toISOString() }), ...(pageToken ? { pageToken } : {}) }).toString();
          const data = await call(url.toString(), { signal: AbortSignal.timeout(30_000) });
          const items = collectionItems(data, 'calendar#events', 250, 'Calendar delta');
          if (!items.every(item => validCalendarEvent(item) && optionalInstant(item.updated) && optionalInstant(item.created)) || (data.nextSyncToken !== undefined && !validProviderToken(data.nextSyncToken))) throw new Error('invalid Calendar delta response');
          events.push(...items as GoogleEvent[]);
          if (typeof data.nextSyncToken === 'string') return { events, syncToken: data.nextSyncToken };
          pageToken = data.nextPageToken as string | undefined;
          if (!pageToken) throw new Error('invalid Calendar delta response');
        }
        return null;
      };
      const project = (event: GoogleEvent): CalendarDeltaEvent => {
        const block = event.extendedProperties?.private?.waldoBlock;
        return {
          ...item({ ...event, start: event.start ?? {}, end: event.end ?? {} }), status: event.status ?? 'confirmed', created: event.created ?? '',
          ...(event.status !== 'cancelled' && event.organizer?.self !== true && event.attendees?.find(a => a.self)?.responseStatus === 'needsAction' ? { invite: true as const } : {}),
          ...(Array.isArray(event.recurrence) && event.recurrence.length ? { series: true as const } : {}),
          ...(block === 'deep_work' || block === 'rest' ? { waldo_block: block } : {}),
        };
      };
      let found: Awaited<ReturnType<typeof read>>;
      try { found = await read(syncToken); } catch (error) {
        if (!(error instanceof GoogleError) || error.status !== 410 || syncToken === null) throw error;
        const baseline = await read(null);
        return baseline ? { state: 'rebased', sync_token: baseline.syncToken, resync: baseline.events.map(project) } : { state: 'capped' };
      }
      if (!found) return { state: 'capped' };
      if (syncToken === null) return { state: 'rebased', sync_token: found.syncToken };
      return { state: 'delta', sync_token: found.syncToken, events: found.events.map(project) };
    },
    // A1: arbitrary Gmail search - the model builds q clauses (from:, subject:, words) and the
    // handler appends after:/before: from the date range. Same metadata projection as newMail.
    async searchMail(query, limit) {
      return mailItems(await listIds(query, limit));
    },
    async readThread(threadId, limit) {
      return (await threadPage(threadId, limit)).messages;
    },
    threadPage,
    async mailAttachment(messageId, partId) {
      if (!validGoogleId(messageId) || !/^[0-9.]{1,64}$/.test(partId)) throw new Error('invalid Gmail attachment target');
      const message = await call(`${GMAIL}/${encodeURIComponent(messageId)}?format=full`) as GmailFullMessage;
      if (!message || message.id !== messageId) throw new Error('invalid Gmail message response');
      const find = (part: GmailPayload | undefined): GmailPayload | null => !part ? null : part.partId === partId ? part : part.parts?.map(find).find(Boolean) ?? null;
      const part = find(message.payload);
      if (!part || !attachedFile(part)) throw new GoogleError(404, 'no attachment with that part_id on this message');
      // The attachmentId is read again on every call: Gmail does not keep it stable between reads of a message.
      const data = part.body?.data ?? (part.body?.attachmentId
        ? (await call(`${GMAIL}/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(part.body.attachmentId)}`) as { data?: unknown }).data
        : '');
      if (typeof data !== 'string') throw new Error('invalid Gmail attachment response');
      const bytes = b64urlBytes(data);
      let binary = '';
      for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
      return { filename: (part.filename || part.mimeType || 'attachment').slice(0, 255), mime_type: (part.mimeType ?? 'application/octet-stream').slice(0, 255), size: bytes.length, data_base64: btoa(binary) }; // fence: schema (attachment name and type fields)
    },
    async tasks(status, limit) {
      const url = new URL('https://tasks.googleapis.com/tasks/v1/lists/@default/tasks');
      // Google Tasks has no in-progress state: todo and in_progress both read the open list;
      // the handler says so on the result when the owner filtered for in_progress.
      const want = status === 'done' ? 'completed' : 'needsAction';
      url.search = new URLSearchParams({
        maxResults: String(limit), showHidden: 'false',
        showCompleted: status === 'done' || status === 'all' ? 'true' : 'false',
      }).toString();
      const json = await call(url.toString()) as { items?: GoogleTask[] };
      return (json.items ?? [])
        .filter((task) => status === 'all' || task.status === want)
        .map((task) => ({
          id: task.id, title: task.title ?? '(no title)', status: task.status === 'completed' ? 'done' as const : 'todo' as const,
          ...(task.due ? { due: task.due } : {}), ...(task.updated ? { updated: task.updated } : {}),
        }));
    },
    async draft(input) {
      const raw = b64url(new TextEncoder().encode(buildMime(input)));
      const json = await call('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: { raw, ...(input.threadId ? { threadId: input.threadId } : {}) } }),
      }) as { id: string; message?: { id?: string; threadId?: string } };
      return { draft_id: json.id, ...(json.message?.id ? { message_id: json.message.id } : {}), ...(json.message?.threadId ? { thread_id: json.message.threadId } : {}) };
    },
    async findDraftByMessageId(messageId) {
      if (!validMessageId(messageId)) throw new Error('invalid draft Message-ID');
      const list = new URL('https://gmail.googleapis.com/gmail/v1/users/me/drafts');
      list.search = new URLSearchParams({ q: `rfc822msgid:${messageId}`, maxResults: '1' }).toString();
      const { drafts = [] } = await call(list.toString()) as { drafts?: { id: string; message?: { id: string } }[] };
      return drafts[0] ? { draft_id: drafts[0].id, ...(drafts[0].message ? { message_id: drafts[0].message.id } : {}) } : null;
    },
    async sendRaw(raw, threadId) {
      const json = await call('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }),
      }) as { id: string; threadId?: string };
      return { message_id: json.id, ...(json.threadId ? { thread_id: json.threadId } : {}) };
    },
    async findSentByMessageId(messageId, threadId, sentId) {
      if (!validMessageId(messageId)) throw new Error('invalid Sent Message-ID');
      const metadata = async (id: string) => {
        const value = await call(`${GMAIL}/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Message-ID`) as { id?: string; threadId?: string; labelIds?: string[]; payload?: GmailPayload };
        const ids = value.payload?.headers?.filter(h => h.name.toLowerCase() === 'message-id');
        return { value, evidence: { message_id: value.id, thread_id: value.threadId, label_ids: value.labelIds, rfc822_message_id: ids?.length === 1 ? ids[0]!.value.trim() : undefined } };
      };
      if (validGoogleId(sentId)) return (await metadata(sentId)).evidence as SentEvidence;
      const list = new URL(GMAIL);
      list.search = new URLSearchParams({ q: `in:sent rfc822msgid:${messageId.slice(1,-1)}`, maxResults: '10' }).toString();
      const { messages = [] } = await call(list.toString()) as { messages?: { id: string }[] };
      if (!Array.isArray(messages) || messages.length > 10) throw new Error('invalid Sent search response');
      for (const candidate of messages) {
        if (typeof candidate?.id !== 'string' || !candidate.id) continue;
        const { value, evidence } = await metadata(candidate.id);
        if (value.id === candidate.id && verifiedSent(evidence, messageId, threadId)) return evidence;
      }
      return false;
    },
  };
}

// Kept self-contained: this connector also runs in the Deno edge function, without
// a workspace package import map. Calendar query bounds must be offset-bearing instants.
const validCalendarInstant = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const day = value.slice(0,10);
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10) === day;
};

// A timed event may have start equal to end (for example endTimeUnspecified); that is provider data, not a malformed page.
const validCalendarEvent = (value: unknown): value is GoogleEvent => {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!object(value) || typeof value.id !== 'string' || !value.id || value.id.length > 1024) return false;
  if (value.status === 'cancelled') return true;
  const endpoint = (v: unknown) => {
    if (!object(v) || (v.date !== undefined && v.dateTime !== undefined)) return null;
    if (typeof v.dateTime === 'string' && validCalendarInstant(v.dateTime)) return {allDay:false,at:Date.parse(v.dateTime)};
    if (typeof v.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(v.date) && Number.isFinite(Date.parse(v.date)) && new Date(v.date).toISOString().slice(0,10) === v.date) return {allDay:true,at:Date.parse(v.date)};
    return null;
  };
  const start=endpoint(value.start),end=endpoint(value.end);
  return !!start && !!end && start.allDay===end.allDay && start.at<=end.at && ['summary','location','description','etag'].every(k => value[k] === undefined || typeof value[k] === 'string') && (value.attendees === undefined || (Array.isArray(value.attendees) && value.attendees.every(a => object(a) && (a.self === undefined || typeof a.self === 'boolean') && (a.responseStatus === undefined || typeof a.responseStatus === 'string'))));
};

const calendarSourceUrl = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && ['calendar.google.com', 'www.google.com'].includes(url.hostname) && url.pathname.startsWith('/calendar/')
      && value.length <= 2048 && url.href.length <= 2048 ? url.href : undefined;
  } catch { return undefined; }
};
// Google's largest page; a longer listing is read page by page.
const REST_LISTING_PAGE = 2_500;
const calendarMarker = (operationMarker?: string) => operationMarker ? { extendedProperties: { private: { waldoOperation: operationMarker } } } : {};
// Only a create names the kind. A move or cancel patches the marker alone, and a patch leaves the keys it does not name.
const calendarTags = (operationMarker?: string, block?: CalendarBlock, made?: boolean) => operationMarker || block || made
  ? { extendedProperties: { private: { ...(operationMarker ? { waldoOperation: operationMarker } : {}), ...(block ? { waldoBlock: block } : {}), ...(made ? { waldoMade: '1' } : {}) } } } : {};
const calendarTimes = (start: string, end: string) => {
  const date = (v: string) => /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toISOString().slice(0,10) === v;
  const allDay = date(start) && date(end);
  if ((!allDay && (!validCalendarInstant(start) || !validCalendarInstant(end))) || Date.parse(start) >= Date.parse(end)) throw new Error('invalid Calendar mutation times');
  // PATCH merges nested fields, so explicitly clear the previous representation.
  return allDay ? {start:{date:start,dateTime:null},end:{date:end,dateTime:null}} : {start:{dateTime:start,date:null},end:{dateTime:end,date:null}};
};
const toItem = (event: GoogleEvent, details: boolean, ownerStatus: boolean): CalendarItem => ({
  id: event.id, title: event.summary ?? '(no title)',
  start: event.start?.dateTime ?? event.start?.date ?? '', end: event.end?.dateTime ?? event.end?.date ?? '',
  all_day: event.start?.dateTime === undefined,
  ...(event.location ? { location: event.location } : {}),
  // The whole description (an agenda, a dial-in block, a pre-read list); a long result is stored and paged by the tool layer.
  ...(event.description?.trim() ? { description: event.description.trim() } : {}),
  ...(event.attendees?.length ? { attendees: event.attendees.length } : {}),
  ...(event.etag ? { etag: event.etag } : {}),
  ...(typeof event.eventType === 'string' && event.eventType.length > 0 && event.eventType.length <= 64 ? { event_type: event.eventType } : {}),
  // Waldo's markers are 64 lowercase hex characters; any other value there isn't Waldo's, so it is never reported as one.
  ...(typeof event.extendedProperties?.private?.waldoOperation === 'string' && /^[0-9a-f]{64}$/.test(event.extendedProperties.private.waldoOperation) ? { operation_marker: event.extendedProperties.private.waldoOperation } : {}),
  ...(event.extendedProperties?.private?.waldoMade === '1' ? { waldo_made: true as const } : {}),
  ...(typeof event.iCalUID === 'string' && event.iCalUID.length > 0 && event.iCalUID.length <= 1024 ? { ical_uid: event.iCalUID } : {}),
  ...(['confirmed', 'tentative', 'cancelled'].includes(event.status ?? '') ? { status: event.status as CalendarItem['status'] } : {}),
  ...(typeof event.updated === 'string' && validCalendarInstant(event.updated) ? { updated: event.updated } : {}),
  ...(typeof event.recurringEventId === 'string' ? { recurring_event_id: event.recurringEventId.slice(0, 1024) } : {}),
  ...(typeof event.originalStartTime?.dateTime === 'string' && validCalendarInstant(event.originalStartTime.dateTime) ? { original_start: event.originalStartTime.dateTime } : {}),
  ...(calendarSourceUrl(event.htmlLink) ? { source_url: calendarSourceUrl(event.htmlLink) } : {}),
  // The other people in the meeting, like attendee_emails: the owner's own entry (self) is never one of them.
  ...(event.attendees?.some(a => typeof a.displayName === 'string' && a.displayName.trim() && a.responseStatus !== 'declined' && !a.self) ? { attendee_names: event.attendees.filter(a => a.responseStatus !== 'declined' && !a.self && typeof a.displayName === 'string' && a.displayName.trim()).slice(0, 20).map(a => a.displayName!.trim().slice(0, 200)) } : {}),
  ...(details ? detailsOf(event) : {}),
  ...(ownerStatus ? ownerStatusOf(event) : {}),
});
// Set only when the owner organized the event or accepted it. An invite they haven't answered, or answered
// tentatively, gets neither: its title and attendee list were written by someone else.
const ownerStatusOf = (event: GoogleEvent): Pick<CalendarItem, 'owner_status'> =>
  event.organizer?.self === true ? { owner_status: 'organizer' }
    : event.attendees?.find(a => a.self)?.responseStatus === 'accepted' ? { owner_status: 'accepted' } : {};
const detailsOf = (event: GoogleEvent): Pick<CalendarItem, 'attendee_emails' | 'conference_url' | 'attachments'> => ({
  // The owner's own entry (self) is never listed: a meeting's attendees are the other people in it.
  ...(event.attendees?.some(a => typeof a.email === 'string' && a.email.trim() && a.responseStatus !== 'declined' && !a.self) ? { attendee_emails: event.attendees.filter(a => a.responseStatus !== 'declined' && !a.self && typeof a.email === 'string' && a.email.trim()).slice(0, 20).map(a => a.email!.trim().slice(0, 320)) } : {}),
  ...(conferenceUrl(event) ? { conference_url: conferenceUrl(event) } : {}),
  ...(attachmentsOf(event).length ? { attachments: attachmentsOf(event) } : {}),
});

// The delta reads stop at these many pages: 500 history records, or 2,000 events in a calendar's baseline.
const MAIL_DELTA_PAGES = 5;
const CALENDAR_DELTA_PAGES = 8;
const DELTA_HISTORY_TYPES = ['messageAdded', 'labelAdded', 'labelRemoved'] as const;
type HistoryMessage = Readonly<{ id: string; threadId: string; labelIds?: readonly string[] }>;
type LabelEntry = Readonly<{ message: HistoryMessage; labelIds: readonly string[] }>;
type GmailHistoryRecord = Readonly<{ messagesAdded?: readonly Readonly<{ message: HistoryMessage }>[]; labelsAdded?: readonly LabelEntry[]; labelsRemoved?: readonly LabelEntry[] }>;
const validHistoryMessage = (value: unknown): value is HistoryMessage => isObject(value) && validGoogleId(value.id) && validGoogleId(value.threadId)
  && (value.labelIds === undefined || (Array.isArray(value.labelIds) && value.labelIds.every(label => typeof label === 'string')));
const validHistoryRecord = (value: unknown): boolean => {
  if (!isObject(value)) return false;
  const entries = (key: string, label: boolean) => value[key] === undefined || (Array.isArray(value[key]) && (value[key] as unknown[]).every(entry => isObject(entry) && validHistoryMessage(entry.message)
    && (!label || (Array.isArray(entry.labelIds) && entry.labelIds.every(id => typeof id === 'string')))));
  return entries('messagesAdded', false) && entries('labelsAdded', true) && entries('labelsRemoved', true);
};
// The inbox writes every new mail as a fact except these (rulings: drop only Spam and Trash). No INBOX requirement: mail a
// filter skipped past the inbox counts. Whether Drafts and Sent are facts is still open with the owner; this one constant
// decides it for the push path and the backfill. Both stay readable by tool either way.
export const NOT_A_MAIL_FACT: readonly string[] = ['SPAM', 'TRASH'];
type HistoryRecordWithId = GmailHistoryRecord & Readonly<{ id?: string }>;
export const newMailOf = (records: readonly HistoryRecordWithId[]): readonly Readonly<{ message: HistoryMessage; history_id: string }>[] => {
  const added = new Map<string, Readonly<{ message: HistoryMessage; history_id: string }>>();
  for (const record of records) for (const { message } of record.messagesAdded ?? []) {
    if ((message.labelIds ?? []).some(label => NOT_A_MAIL_FACT.includes(label)) || added.has(message.id)) continue;
    added.set(message.id, { message, history_id: typeof record.id === 'string' && /^\d{1,30}$/.test(record.id) ? record.id : '0' });
  }
  return [...added.values()];
};
// What the owner did with messages, each with the history record it came from (read, archived, starred).
export const mailStatesOf = (records: readonly HistoryRecordWithId[]): readonly MailStateItem[] => records.flatMap(record => {
  const at = typeof record.id === 'string' && /^\d{1,30}$/.test(record.id) ? record.id : '0';
  return historyChanges([record]).labels.map(change => ({ ...change, history_id: at }));
});
// Label changes say what the owner did with a message: read it, archived it, starred it.
const historyChanges = (records: readonly GmailHistoryRecord[]): Readonly<{ added: readonly HistoryMessage[]; labels: readonly MailLabelChange[] }> => {
  const added = new Map<string, HistoryMessage>();
  const labels: MailLabelChange[] = [];
  const label = (entry: LabelEntry, change: MailLabelChange['change']) => labels.push({ message_id: entry.message.id, thread_id: entry.message.threadId, change });
  for (const record of records) {
    for (const { message } of record.messagesAdded ?? []) {
      const ids = message.labelIds ?? [];
      if (ids.includes('INBOX') && !ids.some(id => NOT_A_MAIL_FACT.includes(id))) added.set(message.id, message);
    }
    for (const entry of record.labelsAdded ?? []) if (entry.labelIds.includes('STARRED')) label(entry, 'starred');
    for (const entry of record.labelsRemoved ?? []) {
      if (entry.labelIds.includes('UNREAD')) label(entry, 'read');
      if (entry.labelIds.includes('INBOX')) label(entry, 'archived');
    }
  }
  return { added: [...added.values()], labels };
};

type GoogleEvent = {
  id: string; iCalUID?: string; etag?: string; eventType?: string; status?: string; transparency?: string; summary?: string; location?: string; description?: string; created?: string; updated?: string; recurringEventId?: string; originalStartTime?: { dateTime?: string; date?: string }; htmlLink?: string;
  recurrence?: string[];
  start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string };
  extendedProperties?: { private?: Record<string,string> };
  attendees?: { self?: boolean; responseStatus?: string; displayName?: string; email?: string }[];
  organizer?: { self?: boolean };
  hangoutLink?: string; conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  attachments?: { fileId?: string; title?: string }[];
};
const httpsUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try { return new URL(value).protocol === 'https:' ? value : undefined; } catch { return undefined; }
};
const conferenceUrl = (event: GoogleEvent): string | undefined =>
  httpsUrl(event.hangoutLink) ?? httpsUrl(event.conferenceData?.entryPoints?.find(point => point.entryPointType === 'video')?.uri);
const attachmentsOf = (event: GoogleEvent): CalendarAttachment[] => (event.attachments ?? [])
  .filter(attachment => typeof attachment.title === 'string' && attachment.title.trim())
  .slice(0, 20)
  .map(attachment => ({ title: attachment.title!.trim().slice(0, 255), ...(validGoogleId(attachment.fileId) ? { file_id: attachment.fileId } : {}) }));
