import { healthNotifier, type EdgeQueueEnv } from '../ingress/edge';
import { isHealthChart, type ConversationEntry, type ConversationHealthChart } from '@waldo/contracts';
import { iMessageSendUrl } from './imessage/send-url';
import { appUploadHeaders } from './app-uploads';
import { APP_CHAT_UPLOAD_KIND_HEADER, APP_CHAT_UPLOAD_MAX_BYTES, APP_CHAT_UPLOAD_NAME_HEADER, APP_CHAT_UPLOAD_PATH, APP_CONTRACT_HEADER, APP_DEVICE_FOCUS_PATH, APP_DEVICE_TIMEZONE_PATH, APP_SEND_MAX_WIRE_BYTES, appAuthOptionsV1Schema, appContractRevision, appJoinRequestV1Schema, appCodeRequestSchema, appContractHeaderV1Schema, appIdTokenRequestV1Schema, appIMessageLinkCodeV1Schema, appVerifyRequestV1Schema, appSendRequestV1Schema, appSessionV1Schema, type AppMessageV1 } from '../../../contracts/src/app/core';
import type { AppApprovalCards } from './approvals';
import { appQuickRepliesPart } from './surfaces/app';
import { consoleAuth, sessionFamily, signedInRecently, type ConsoleAuth, type EmailSignIn } from '../identity/console-auth';
import { passkeyDirectory } from '../identity/passkey-directory';
import { handlePasskeys, handlePasskeySignIn, passkeyConfig, type PasskeyEnv } from './app-passkeys';
import { APP_PASSKEYS_PATH } from '../../../contracts/src/app/passkeys';
import { readOwnerDemand } from '../health/calendar-demand-route';
import { notifyOwnerHealthSamples, notifyOwnerPlaceArrived, notifyOwnerPlaceMoved, notifyOwnerZoneChange, type ArrivalPlace } from '../health/zone-change-route';
import { wakeFreshMs } from '../health/wake-notice';
import { linkCodeHash, type OwnerDirectoryEnv } from '../identity/owner-directory';
import { signedRpc } from '../identity/owner-directory';
import { dailyScoresFor } from '../health/scores';
import { passiveLoadSources } from '../health/producer';
import { APP_HEALTH_PATH, handleAppHealth, invokeHealth } from './app-health';
import { APP_DEVICE_CONTEXT_PATH, handleAppDeviceContext } from './app-device-context';
import { APP_SCREEN_TIME_PATH, handleAppScreenTime } from './app-screen-time';
import { APP_PHONE_CONTEXT_PATH, handlePhoneContext } from '../ingress/phone-context-route';
import { APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1 } from '../../../contracts/src/app/device-signals';
import { DEVICE_SIGNAL_PATHS } from './device-signals';
import { PHONE_CONTACTS_DO_PATH } from './phone-contacts';
import { consentPage } from '../output/consent-page';

export const APP_CONSENT_PATH = '/app/v1/consent';
import { APP_CALENDAR_DAY_PATH } from './app-calendar-day';
import { APP_HOME_CARD_PATH } from '../../../contracts/src/app/home-card';
import { APP_CALENDAR_PROPOSALS_PATH } from './app-calendar-proposal';
import { APP_TODAY_PATH, appToday } from './app-today';
import { APP_WATCHING_PATH } from './app-watching';
import { APP_GOOGLE_PICTURE_PATH_V1 } from '../../../contracts/src/app/controls';
import { replyChartSeriesPartV1Schema } from '../../../contracts/src/app/parts';
import type { ChartSeriesPart } from '../tools/live/show-chart';
import { appDeviceMutationResultV1Schema, appDeviceRegisterV1Schema, appDeviceRevokeV1Schema, appDevicesResultV1Schema } from '../../../contracts/src/app/devices';
import { APP_ONBOARDING_PATHS } from './app-onboarding';
import { APP_FILES_PATH } from './app-files';
import { OUTPUT_APP_PATHS } from '../output/owner-output';
import { SCREEN_APP_PATHS } from '../output/screen-routes';
import { APP_SYNC_ANSWER_HEADER, APP_SYNC_SOCKET_PATH, type PhonePullTopicV1 } from '../../../contracts/src/app/sync';
import { APP_PROVIDERS_PATH, handleAppHealthProviders } from '../health/providers/app-providers';
import { fenceSession } from './session-fence';
import { CONSOLE_AUTH_WINDOW_SECONDS, CONSOLE_OTP_SEND_LIMIT, CONSOLE_OTP_VERIFY_LIMIT } from './console-signin';
import { publicOrigin, type PublicOriginEnv } from '../connectors/public-origin';
import { APP_RATING_SUFFIX } from './app-rating';
import { openSignupFor, openSignupOn, type OpenSignupEnv } from '../identity/open-signup';
import { markOpenOwner } from '../identity/open-owner-hold';
import { APP_DEVICE_CALENDAR_PATH } from './device-calendar';
import { DEVICE_CALENDAR_MAX_REQUEST_BYTES_V1 } from '../../../contracts/src/app/device-context';
import { APP_WEATHER_PATH_V1 } from '../../../contracts/src/app/weather';
import { cacheApiWeatherCache, weatherKit, weatherKitCredentials, type WeatherKitEnv } from '../connectors/weatherkit';
import { weatherPlaceBook } from '../tools/live/weather';
import { placeWeatherFact } from '../inbox/weather';
import { handleAppWeather } from './app-weather';
// HEALTH_FORM_V11: with HEALTH_PROVISIONAL_SCORES, the row's Form is form.v11 (owner ruling 17). Off unless "1".
type FormSwitchEnv = Readonly<{ HEALTH_FORM_V11?: string }>;

export const APP_PATH = '/app/v1';
const APP_IMESSAGE_LINK_CODE_PATH = `${APP_PATH}/channels/imessage/link-code`;
export const APP_CHAT_PATH = `${APP_PATH}/chat/main`;
export const APP_THREADS_PATH = `${APP_PATH}/threads`;
export const APP_CHAT_SEND_PATH = `${APP_CHAT_PATH}/messages`;
export const APP_APPROVALS_PATH = `${APP_PATH}/approvals`;
export const APP_APPROVAL_DECISIONS_PATH = `${APP_APPROVALS_PATH}/decisions`;
export const APP_AUTONOMY_PATH = `${APP_PATH}/autonomy`;
export const APP_AUTONOMY_CHANGES_PATH = `${APP_AUTONOMY_PATH}/changes`;
export const APP_DEVICES_PATH = `${APP_PATH}/devices`;
const MAX_BODY_BYTES = 8192;
const authRevision = (request: Request) => appContractRevision(request.headers.get(APP_CONTRACT_HEADER), 'auth');

// APP_ID_TOKEN_SIGNIN "1" serves Sign in with Apple and Google; otherwise the route answers 404 and the app offers the email code.
type AppEnv = OwnerDirectoryEnv & PasskeyEnv & PublicOriginEnv & OpenSignupEnv & EdgeQueueEnv & WeatherKitEnv & Readonly<{ OWNER_DO?: DurableObjectNamespace; RESPONSIBILITY_RATE_LIMITER?: RateLimit; IMESSAGE_WALDO_ADDRESS?: string; APP_ID_TOKEN_SIGNIN?: string; HEALTH_PROVISIONAL_SCORES?: string; HEALTH_TRAINING_LOAD?: string; HEALTH_SCORE_PARTS?: string; HEALTH_USUAL?: string; HEALTH_DAY_LOAD?: string; HEALTH_PASSIVE_LOAD?: string; HEALTH_STRESS_CURVE?: string; HEALTH_FORM_CURVE?: string; HEALTH_COACHING?: string; HEALTH_WEAR_HRV?: string; HEALTH_WEAR_ALL_DAY?: string; SCREEN_TIME?: string; PHONE_CONTEXT?: string; DEVICE_SIGNALS?: string; APP_CONTEXT_RATE_LIMITER?: RateLimit; DEVICE_PLACE?: string; DEVICE_WEATHER?: string; DEVICE_CALENDAR?: string; WAKE_BRIEF?: string; WAKE_BRIEF_FRESH_MIN?: string; APP_CHAT_ATTACHMENTS?: string; WORKOUT_WAKE?: string; ARRIVAL_LOOK?: string }>;

const UPLOAD_READ_MS = 60_000;
// Errors before authentication share one shape so the app cannot learn who is invited.
const fail = (status: 401 | 403 | 404 | 405 | 413 | 429 | 503) => Response.json({ error: 'unavailable' }, { status, headers: { 'cache-control': 'no-store', ...(status === 429 ? { 'retry-after': '60' } : {}) } });
const ok = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
// An auth refusal named by its own error (appAuthErrorV1Schema), so the app can say what happened.
const refuse = (status: 403 | 429, error: 'invalid_request' | 'signup_closed' | 'rate_limited' | 'token_refused' | 'no_email' | 'ticket_invalid') =>
  Response.json({ error }, { status, headers: { 'cache-control': 'no-store', ...(status === 429 ? { 'retry-after': '60' } : {}) } });
// App sign-in attempts from one network address in CONSOLE_AUTH_WINDOW_SECONDS, across code, verify, id_token and join. A cohort
// signs up together from one network (a gym's members on its Wi-Fi): 60 people at about 4 calls each in one 15-minute window is
// 240, so 400 leaves room for retries. Each email keeps its own tighter limits, which are what stop a code being guessed. Kept
// under its own key, apart from the console's 30.
export const APP_AUTH_IP_LIMIT = 400;

const readJson = async (request: Request): Promise<Record<string, unknown> | null> => {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return null;
  const bytes = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!bytes) return null;
  let text: string; try { text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes); } catch { return null; }
  try { const value: unknown = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
};
export const readBoundedBody = async (request:Request, max:number, timeoutMs=5000):Promise<Uint8Array|null> => {
  if (!request.body) return new Uint8Array();
  const reader=request.body.getReader(), chunks:Uint8Array[]=[]; let size=0, expired=false;
  const timer=setTimeout(()=>{expired=true;void reader.cancel();},timeoutMs);
  try { for(;;){const part=await reader.read();if(expired)return null;if(part.done)break;size+=part.value.byteLength;if(size>max){await reader.cancel();return null;}chunks.push(part.value);} }
  catch{return null;} finally{clearTimeout(timer);reader.releaseLock();}
  const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.byteLength;}return bytes;
};

// The Worker's half of a chat upload, for the app's bearer and the console's owner cookie alike. It spends its own per-owner
// budget and is bounded at the attachment cap before it is read; a voice note or photo comes from a phone, so the read may take
// up to a minute. Off, the route is not there. The owner object stays the authority on what it keeps.
// Contacts are the owner object's (channels/phone-contacts.ts): a contacts request goes there with the session it came on.
const phoneContactsOwner = async (owners: DurableObjectNamespace, doName: string, sessionHash: string) => (op: 'consents' | 'consent' | 'contacts', body: string | null) =>
  owners.get(owners.idFromName(doName)).fetch(new Request(`https://telegram-owner${PHONE_CONTACTS_DO_PATH}${op}`, {
    method: body === null ? 'GET' : 'POST',
    headers: { 'x-waldo-do-name': doName, 'x-waldo-app-session-hash': sessionHash, ...(body === null ? {} : { 'content-type': 'application/json' }) },
    ...(body === null ? {} : { body }),
  }));

export const forwardAppUpload = async (request: Request, env: Readonly<{ owners: DurableObjectNamespace; limiter: RateLimit; on: boolean }>, doName: string, sessionHash: string): Promise<Response> => {
  if (!env.on) return fail(404);
  if (request.method !== 'POST') return fail(405);
  try { if (!(await env.limiter.limit({ key: `app-upload:${doName}` })).success) return fail(429); } catch { return fail(503); }
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > APP_CHAT_UPLOAD_MAX_BYTES)) return fail(413);
  const asked = appUploadHeaders(request.headers);
  if ('refused' in asked) return Response.json({ error: asked.refused.error }, { status: asked.refused.status, headers: { 'cache-control': 'no-store' } });
  const body = await readBoundedBody(request, APP_CHAT_UPLOAD_MAX_BYTES, UPLOAD_READ_MS);
  if (!body) return fail(413);
  const forwarded = new Request(`https://telegram-owner${APP_CHAT_UPLOAD_PATH}`, { method: 'POST', body, headers: {
    'x-waldo-do-name': doName, 'x-waldo-app-session-hash': sessionHash,
    'content-type': request.headers.get('content-type') ?? '', [APP_CHAT_UPLOAD_KIND_HEADER]: request.headers.get(APP_CHAT_UPLOAD_KIND_HEADER) ?? '',
    ...(request.headers.has(APP_CHAT_UPLOAD_NAME_HEADER) ? { [APP_CHAT_UPLOAD_NAME_HEADER]: request.headers.get(APP_CHAT_UPLOAD_NAME_HEADER)! } : {}),
  } });
  try { return await env.owners.get(env.owners.idFromName(doName)).fetch(forwarded); } catch { return fail(503); }
};

const bearer = (request: Request): string | null => {
  const match = /^Bearer ([^\s]{20,512})$/.exec(request.headers.get('authorization') ?? '');
  return match ? match[1]! : null;
};

// The app credential is its own signed artifact backed by a server-side session row; it is never a console cookie.
const sessionIdOf = (credential: string): string | null => {
  const sigDot = credential.lastIndexOf('.');
  const sessionDot = sigDot > 0 ? credential.lastIndexOf('.', sigDot - 1) : -1;
  return sessionDot > 0 ? credential.slice(sessionDot + 1, sigDot) : null;
};

const authenticate = async (request: Request, auth: ConsoleAuth): Promise<{ doName: string; credential: string } | 'unauthenticated' | 'unavailable'> => {
  const credential = bearer(request);
  if (!credential) return 'unauthenticated';
  try {
    const doName = await auth.readAppCredential(credential);
    return doName ? { doName, credential } : 'unauthenticated';
  } catch { return 'unavailable'; }
};

// An identity token is keyed by its digest: the throttle table keeps its keys.
const admit = async (env: AppEnv, auth: ConsoleAuth, request: Request, kind: 'send' | 'verify' | 'id_token' | 'join' | 'passkey', address: string): Promise<'ok' | 'limited' | 'unavailable'> => {
  if (!env.RESPONSIBILITY_RATE_LIMITER) return 'unavailable';
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  try {
    const edgeEmail = (await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-${kind}:${address}` })).success;
    const edgeIp = (await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-${kind}-ip:${ip}` })).success;
    if (!edgeEmail || !edgeIp) return 'limited';
    const limit = kind === 'send' ? CONSOLE_OTP_SEND_LIMIT : CONSOLE_OTP_VERIFY_LIMIT;
    const durable = (await auth.throttle(`${kind}:${address}`, limit, CONSOLE_AUTH_WINDOW_SECONDS)) && (await auth.throttle(`app-ip:${ip}`, APP_AUTH_IP_LIMIT, CONSOLE_AUTH_WINDOW_SECONDS));
    return durable ? 'ok' : 'limited';
  } catch { return 'unavailable'; }
};

// The app renews a day into a 30-day session and halfway through a shorter one. Only /auth/renew says so: installed apps
// read GET /session and /auth/verify with a strict parser that refuses any key they were not built with.
const renewAfter = (created: number, expires: number) => created + Math.min(24 * 60 * 60_000, Math.floor((expires - created) / 2));
const sessionView = async (auth: ConsoleAuth, doName: string, credential: string, renewal = false) => {
  const sessionId = sessionIdOf(credential);
  if (!sessionId) throw new Error('invalid session');
  const hash = await linkCodeHash(sessionId);
  const row = (await auth.listSessions(doName)).find(value => value.session === hash);
  const created = row ? Date.parse(row.created_at) : NaN, expires = row ? Date.parse(row.expires_at) : NaN;
  if (!Number.isFinite(created) || !Number.isFinite(expires) || expires <= Date.now()) throw new Error('expired session');
  return appSessionV1Schema.parse({ state: 'active', session_ref: `sess_${hash}`, account_ref: `acct_${await linkCodeHash(doName)}`, surface: 'app',
    absolute_expires_at: expires, ...(renewal ? { renew_after: renewAfter(created, expires) } : {}) });
};

// The installation's push registration, held in the directory's Vault custody for this session. A token goes to the
// directory once and never comes back: answers carry the device without it.
const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
const withoutDelivery = (row: unknown) => { const { delivery: _delivery, ...device } = (row ?? {}) as Record<string, unknown>; return device; };
const devicesRequest = async (request: Request, path: string, who: { doName: string; credential: string }, call: ReturnType<typeof signedRpc>): Promise<Response> => {
  const sessionId = sessionIdOf(who.credential);
  if (!call || !sessionId) return fail(503);
  const hash = await linkCodeHash(sessionId), doName = who.doName;
  const stale = () => Response.json({ error: 'conflict', code: 'stale_read' }, { status: 409, headers: { 'cache-control': 'no-store' } });
  let answer: unknown;
  if (path === APP_DEVICES_PATH) {
    if (request.method !== 'GET') return fail(405);
    try { answer = await call('app_push_list', `app.push.list.${doName}.${hash}`, { p_do_name: doName, p_session_hash: hash }); } catch { return fail(503); }
    if (answer === null) return fail(401);
    const listed = appDevicesResultV1Schema.safeParse({ devices: Array.isArray(answer) ? answer.map(withoutDelivery) : answer });
    return listed.success ? ok(listed.data) : fail(503);
  }
  if (request.method !== 'POST') return fail(405);
  const body = await readJson(request);
  if (path === `${APP_DEVICES_PATH}/register`) {
    const asked = appDeviceRegisterV1Schema.safeParse(body);
    if (!asked.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'cache-control': 'no-store' } });
    const { installation_id: installation, provider, environment, expected_device_epoch: epoch, operation_id: operation, token } = asked.data;
    try {
      answer = await call('app_push_register', `app.push.register.${doName}.${hash}.${installation}.${provider}.${environment}.${epoch}.${operation}.${await sha256Hex(token)}`,
        { p_do_name: doName, p_session_hash: hash, p_installation_id: installation, p_provider: provider, p_environment: environment, p_expected_epoch: epoch, p_operation_id: operation, p_token: token });
    } catch { return fail(503); }
  } else {
    const asked = appDeviceRevokeV1Schema.safeParse(body);
    if (!asked.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'cache-control': 'no-store' } });
    const { installation_id: installation, expected_device_epoch: epoch, operation_id: operation } = asked.data;
    try { answer = await call('app_push_revoke', `app.push.revoke.${doName}.${hash}.${installation}.${epoch}.${operation}`,
      { p_do_name: doName, p_session_hash: hash, p_installation_id: installation, p_expected_epoch: epoch, p_operation_id: operation }); } catch { return fail(503); }
  }
  if (answer === null) return stale();
  const mutation = answer as { device?: unknown; result?: unknown };
  const parsed = appDeviceMutationResultV1Schema.safeParse({ device: withoutDelivery(mutation.device), result: mutation.result });
  return parsed.success ? ok(parsed.data) : fail(503);
};

// The answer to a sign-in that resolved an owner: the same session whichever way the owner proved their email. An owner who
// joined openly has their object marked first, so no credential reaches them before their hold does.
const appSignIn = async (env: AppEnv, auth: ConsoleAuth, doName: string): Promise<Response> => {
  try { if (!(await markOpenOwner(env, auth.openOwnerState, env.OWNER_DO, doName))) return fail(503); } catch { return fail(503); }
  let credential: string | null;
  try { credential = await auth.ownerAppCredential(doName); } catch { credential = null; }
  if (!credential) return fail(503);
  // A new credential opens a 12-hour session; renewing it at once makes it a 30-day one. A directory that cannot renew
  // yet leaves the 12-hour credential.
  const sessionId = sessionIdOf(credential);
  try { credential = (sessionId ? await auth.renewAppCredential(doName, sessionId) : null) ?? credential; }
  catch { console.error(JSON.stringify({ hop: 'app_session_renew', ok: false, code: 'renew_unavailable' })); }
  try { return ok({ ...await sessionView(auth, doName, credential), credential }); } catch { return fail(503); }
};

// The uploads that can answer Waldo's ask for fresh phone data (request_phone_sync), by the topic each answers.
const SYNC_ANSWER_PATHS: Readonly<Record<string, PhonePullTopicV1>> = {
  [`${APP_HEALTH_PATH}/ingest`]: 'health_ingest', [APP_DEVICE_CALENDAR_PATH]: 'phone_calendar', [`${APP_PHONE_CONTEXT_PATH}/contacts`]: 'contacts',
  [`${APP_PHONE_CONTEXT_PATH}/location`]: 'location', [`${APP_DEVICE_CONTEXT_PATH}/place`]: 'device', [`${APP_SCREEN_TIME_PATH}/days`]: 'screen_time',
};
const SYNC_SEQ = /^[1-9][0-9]{0,15}$/;

// App sign-in and the shared main chat. Returns null for paths outside /app/v1 so the caller keeps routing. An upload that
// landed and echoes the sync seq it was asked under tells the owner object, which writes a fact naming the ask it answers.
export const handleApp = async (request: Request, env: AppEnv, auth: ConsoleAuth | null = consoleAuth(env), defer?: (work: Promise<unknown>) => void): Promise<Response | null> => {
  const seen: { doName?: string } = {};
  const response = await routeApp(request, env, auth, defer, seen);
  const topic = SYNC_ANSWER_PATHS[new URL(request.url).pathname], echo = request.headers.get(APP_SYNC_ANSWER_HEADER) ?? '';
  if (!response?.ok || request.method !== 'POST' || !topic || !seen.doName || !SYNC_SEQ.test(echo) || !Number.isSafeInteger(Number(echo)) || !env.OWNER_DO) return response;
  const owner = env.OWNER_DO.get(env.OWNER_DO.idFromName(seen.doName)) as { phoneSyncAnswered?(topic: PhonePullTopicV1, seq: number): Promise<number> };
  const work = Promise.resolve().then(() => owner.phoneSyncAnswered?.(topic, Number(echo)))
    .catch(() => console.error(JSON.stringify({ hop: 'app_sync_answer', ok: false, code: 'owner_unavailable', topic })));
  if (defer) defer(work); else await work;
  return response;
};

const routeApp = async (request: Request, env: AppEnv, auth: ConsoleAuth | null, defer: ((work: Promise<unknown>) => void) | undefined, seen: { doName?: string }): Promise<Response | null> => {
  const url = new URL(request.url);
  if (url.pathname !== APP_PATH && !url.pathname.startsWith(`${APP_PATH}/`)) return null;
  const owners = env.OWNER_DO;
  if (!auth || !owners) return fail(404);

  if (url.pathname === `${APP_PATH}/auth/options`) {
    if (request.method !== 'GET') return fail(405);
    if (!env.RESPONSIBILITY_RATE_LIMITER) return fail(503);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-options-ip:${request.headers.get('cf-connecting-ip') ?? 'unknown'}` })).success) return fail(429); } catch { return fail(503); }
    return ok(appAuthOptionsV1Schema.parse({ open_signup: openSignupOn(env) }));
  }

  if (url.pathname === `${APP_PATH}/auth/code`) {
    if (request.method !== 'POST') return fail(405);
    const body = await readJson(request);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!appCodeRequestSchema.safeParse(body).success) return refuse(403, 'invalid_request');
    const gate = await admit(env, auth, request, 'send', email);
    if (gate === 'limited') return refuse(429, 'rate_limited');
    if (gate === 'unavailable') return fail(503);
    // ok only when a code went out. With open sign-up every address gets one; without it, only members and holders of a matching
    // invite do, so the refusal tells an address it has no account, which only a closed server ever says.
    let sent: boolean;
    try { sent = await auth.sendCode(email, typeof body?.invite === 'string' ? body.invite : '', openSignupFor(env, request)); } catch { return fail(503); }
    return sent ? ok({ ok: true }) : refuse(403, 'signup_closed');
  }

  if (url.pathname === `${APP_PATH}/auth/verify`) {
    if (request.method !== 'POST') return fail(405);
    const body = await readJson(request);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!appVerifyRequestV1Schema.safeParse(body).success) return refuse(403, 'invalid_request');
    const gate = await admit(env, auth, request, 'verify', email);
    if (gate === 'limited') return refuse(429, 'rate_limited');
    if (gate === 'unavailable') return fail(503);
    const invite = typeof body?.invite === 'string' ? body.invite : '', phone = typeof body?.phone === 'string' ? body.phone : '', link = typeof body?.link === 'string' ? body.link : '';
    const open = openSignupFor(env, request), confirmNew = authRevision(request) >= 2;
    let signedIn: EmailSignIn;
    try {
      signedIn = auth.signInWithEmailCode ? await auth.signInWithEmailCode(email, code, { invite, phone, link, open, confirmNew })
        : await auth.verifyOrJoin(email, code, invite, phone, link, open).then(doName => doName ? { state: 'owner', doName } as const : { state: 'code_invalid' } as const);
    } catch { return fail(503); }
    if (signedIn.state === 'owner') return appSignIn(env, auth, signedIn.doName);
    return ok(confirmNew ? signedIn : { state: 'needs_invite' });
  }

  if (url.pathname === `${APP_PATH}/auth/id_token`) {
    if (env.APP_ID_TOKEN_SIGNIN !== '1' || !auth.signInWithIdToken) return fail(404);
    if (request.method !== 'POST') return fail(405);
    const asked = appIdTokenRequestV1Schema.safeParse(await readJson(request));
    if (!asked.success) return refuse(403, 'invalid_request');
    const { provider, id_token: token, nonce, invite, phone } = asked.data;
    const gate = await admit(env, auth, request, 'id_token', await sha256Hex(token));
    if (gate === 'limited') return refuse(429, 'rate_limited');
    if (gate === 'unavailable') return fail(503);
    const confirmNew = authRevision(request) >= 2;
    let signedIn: Awaited<ReturnType<NonNullable<ConsoleAuth['signInWithIdToken']>>>;
    try { signedIn = await auth.signInWithIdToken(provider, token, nonce ?? '', invite ?? '', phone ?? '', openSignupFor(env, request), confirmNew); } catch { return fail(503); }
    if (signedIn.state === 'refused') {
      console.error(JSON.stringify({ hop: 'app_id_token', ok: false, code: signedIn.reason === 'token' ? 'id_token_refused' : 'id_token_no_email', provider }));
      return refuse(403, signedIn.reason === 'token' ? 'token_refused' : 'no_email');
    }
    if (signedIn.state === 'needs_invite' || signedIn.state === 'join_refused' || signedIn.state === 'new_account') return ok(confirmNew && signedIn.state !== 'needs_invite' ? signedIn : { state: 'needs_invite' });
    if (signedIn.state === 'confirm') {
      // Each confirm emails the owner, so it spends the same per-address send budget as /auth/code.
      const sending = await admit(env, auth, request, 'send', signedIn.email);
      if (sending === 'limited') return fail(429);
      if (sending === 'unavailable') return fail(503);
      try { if (!(await auth.sendCode(signedIn.email))) return fail(503); } catch { return fail(503); }
      return ok({ state: 'confirm_with_email_code', email: signedIn.email, link: signedIn.link });
    }
    return appSignIn(env, auth, signedIn.doName);
  }

  // The yes to new_account. The ticket names the person, so its digest is the per-person key, as the token's is for id_token.
  if (url.pathname === `${APP_PATH}/auth/join`) {
    if (!auth.joinWithTicket) return fail(404);
    if (request.method !== 'POST') return fail(405);
    const asked = appJoinRequestV1Schema.safeParse(await readJson(request));
    if (!asked.success) return refuse(403, 'invalid_request');
    const gate = await admit(env, auth, request, 'join', await sha256Hex(asked.data.ticket));
    if (gate === 'limited') return refuse(429, 'rate_limited');
    if (gate === 'unavailable') return fail(503);
    let joined: Awaited<ReturnType<NonNullable<ConsoleAuth['joinWithTicket']>>>;
    try { joined = await auth.joinWithTicket(asked.data.ticket, asked.data.phone ?? '', openSignupFor(env, request)); } catch { return fail(503); }
    if (joined.state === 'ticket_invalid') return refuse(403, 'ticket_invalid');
    if (joined.state === 'join_refused') return ok(joined);
    return appSignIn(env, auth, joined.doName);
  }

  // Passkey sign-in (contract app/passkeys.ts): the same throttle as the other sign-ins, keyed by the credential, and the same session.
  const passkeys = passkeyConfig(env), passkeyBook = passkeys ? passkeyDirectory(env) : null;
  const passkeySignIn = await handlePasskeySignIn(request, url, passkeys, passkeyBook && {
    directory: passkeyBook,
    limitOptions: async () => { try { return (await env.RESPONSIBILITY_RATE_LIMITER!.limit({ key: `app-passkey-options-ip:${request.headers.get('cf-connecting-ip') ?? 'unknown'}` })).success ? 'ok' : 'limited'; } catch { return 'unavailable'; } },
    admit: key => admit(env, auth, request, 'passkey', key),
    signIn: doName => appSignIn(env, auth, doName),
  });
  if (passkeySignIn) return passkeySignIn;

  const who = await authenticate(request, auth);
  if (who === 'unavailable') return fail(503);
  if (who === 'unauthenticated') return fail(401);
  seen.doName = who.doName;
  if (!env.RESPONSIBILITY_RATE_LIMITER) return fail(503);
  // Whether this session signed in within the last two hours, for a link code or provider connection the step-up table gates.
  // Throws when the directory cannot list the sessions. The table loads lazily: its routes reach Durable Object modules,
  // which cannot load in plain Node.
  const signedIn = async () => { const hash = await linkCodeHash(sessionIdOf(who.credential) ?? ''); return signedInRecently((await auth.listSessions(who.doName)).find(row => row.session === hash)?.signed_in_at, Date.now()); };
  // Health uploads can arrive in long runs, so they spend their own per-owner budget and never the chat one.
  if (url.pathname === APP_HEALTH_PATH || url.pathname.startsWith(`${APP_HEALTH_PATH}/`)) {
    // The onboarding history upload can run thousands of chunks, so it spends its own budget and never starves live sync.
    const healthKey = url.pathname.startsWith(`${APP_HEALTH_PATH}/history`) ? `app-health-history:${who.doName}` : `app-health:${who.doName}`;
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: healthKey })).success) return fail(429); } catch { return fail(503); }
    const secret = env.WALDO_ROUTER_HMAC_SECRET, doName = who.doName;
    if (url.pathname === APP_PROVIDERS_PATH || url.pathname.startsWith(`${APP_PROVIDERS_PATH}/`)) return handleAppHealthProviders({ request, url, doName, owners, secret, mayConnect: async () => (await import('./console-step-up')).APP_STEP_UP_ROUTES[`${APP_PROVIDERS_PATH}/connect`]?.gated === false || await signedIn() });
    const ownerFacts = env.OWNER_DO?.get(env.OWNER_DO.idFromName(doName)) as { appendFacts?(facts: readonly unknown[]): Promise<number> } | undefined;
    return handleAppHealth({ request, url, doName, rpc: signedRpc(env), readBody: readBoundedBody, defer,
      onboardingFacts: async facts => { if (!ownerFacts?.appendFacts) throw new Error('owner object unavailable'); await ownerFacts.appendFacts(facts); },
      healthModelUse: async on => { const owner = ownerFacts as { setHealthModelUse?(on: boolean): Promise<void> } | undefined; if (!owner?.setHealthModelUse) throw new Error('owner object unavailable'); await owner.setHealthModelUse(on); },
      healthStorageWithdrawn: async () => { const owner = ownerFacts as { healthStorageWithdrawn?(): Promise<void> } | undefined; if (!owner?.healthStorageWithdrawn) throw new Error('owner object unavailable'); await owner.healthStorageWithdrawn(); },
      providerConsentWithdrawn: async source => { const owner = ownerFacts as { providerConsentWithdrawn?(source: string): Promise<unknown> } | undefined; if (!owner?.providerConsentWithdrawn) throw new Error('owner object unavailable'); await owner.providerConsentWithdrawn(source); }, compute: dailyScoresFor(env.HEALTH_PROVISIONAL_SCORES, (env as AppEnv & FormSwitchEnv).HEALTH_FORM_V11), trainingLoad: env.HEALTH_TRAINING_LOAD === '1', scoreParts: env.HEALTH_SCORE_PARTS === '1', usual: env.HEALTH_USUAL === '1', dayLoad: env.HEALTH_DAY_LOAD === '1', passiveLoad: passiveLoadSources(env.HEALTH_PASSIVE_LOAD), stressCurve: env.HEALTH_STRESS_CURVE === '1', formCurve: env.HEALTH_FORM_CURVE === '1', coaching: env.HEALTH_COACHING === '1', wearHrv: env.HEALTH_WEAR_HRV === '1', wearAllDay: env.HEALTH_WEAR_ALL_DAY === '1',
      ...(env.WAKE_BRIEF === '1' ? { wakeFreshMs: wakeFreshMs(env.WAKE_BRIEF_FRESH_MIN) } : {}),
      ...(env.WORKOUT_WAKE === '1' ? { workoutWake: true } : {}),
      ...(secret ? { readDemand: (range: { from: string; to: string; timezone: string }) => readOwnerDemand(owners, secret, doName, range),
        notifyZoneChange: (day: string) => notifyOwnerZoneChange(owners, secret, doName, day),
        // With the ingress queue: the same notice through the queue; otherwise the signed call to the owner object.
        ...(() => { const notify = healthNotifier(env, doName, { samples: (woke, workout) => notifyOwnerHealthSamples(owners, secret, doName, 'readings', woke, workout), settings: () => notifyOwnerHealthSamples(owners, secret, doName, 'settings') });
          return { notifySamples: notify.samples, notifySettings: notify.settings }; })() } : {}) });
  }
  // The owner's passkeys spend their own per-owner budget; adding one needs a recent sign-in. Off, the routes are not there.
  if (url.pathname === APP_PASSKEYS_PATH || url.pathname.startsWith(`${APP_PASSKEYS_PATH}/`)) {
    if (passkeys && !passkeyBook) return fail(503);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-passkeys:${who.doName}` })).success) return fail(429); } catch { return fail(503); }
    return (await handlePasskeys(request, url, passkeys, passkeyBook && { directory: passkeyBook, doName: who.doName, signedInRecently: signedIn }))!;
  }
  // Screen time spends its own per-owner budget. Off, the routes are not there.
  if (url.pathname === APP_SCREEN_TIME_PATH || url.pathname.startsWith(`${APP_SCREEN_TIME_PATH}/`)) {
    if (env.SCREEN_TIME !== '1') return fail(404);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-screen-time:${who.doName}` })).success) return fail(429); } catch { return fail(503); }
    const owner = env.OWNER_DO?.get(env.OWNER_DO.idFromName(who.doName)) as { appendFacts?(facts: readonly unknown[]): Promise<number> } | undefined;
    return handleAppScreenTime({ request, url, doName: who.doName, rpc: signedRpc(env), readBody: readBoundedBody,
      ...(owner?.appendFacts ? { facts: facts => owner.appendFacts!(facts) } : {}) });
  }
  // Phone contacts and location sharing (contract app/contacts-location.ts). Off, the routes are not there. New contacts and
  // named places become inbox facts through the owner object once it takes them (appendFacts); stored data stays either way.
  // The consent screen (contract app/screens.ts) for contacts and location, composed from the data lane's consent list. Changes
  // go to that lane's own consent endpoint. Off with PHONE_CONTEXT, like the routes it reads.
  if (url.pathname === APP_CONSENT_PATH) {
    if (env.PHONE_CONTEXT !== '1') return fail(404);
    if (request.method !== 'GET') return fail(405);
    const rpc = signedRpc(env);
    if (!rpc) return fail(503);
    const listed = await handlePhoneContext('consents', null, { rpc, doName: who.doName, ownerId: who.doName, limiter: env.APP_CONTEXT_RATE_LIMITER, now: Date.now, facts: async () => undefined,
      owner: await phoneContactsOwner(owners, who.doName, await linkCodeHash(sessionIdOf(who.credential)!)) });
    if (!listed.ok) return listed;
    try { return Response.json(consentPage(await listed.json()), { headers: { 'cache-control': 'no-store' } }); } catch { return fail(503); }
  }
  if (url.pathname.startsWith(`${APP_PHONE_CONTEXT_PATH}/`)) {
    if (env.PHONE_CONTEXT !== '1') return fail(404);
    const op = url.pathname.slice(APP_PHONE_CONTEXT_PATH.length + 1);
    const read = op === 'consents' && request.method === 'GET';
    if (!read && (request.method !== 'POST' || (op !== 'consent' && op !== 'contacts' && op !== 'location'))) return fail(404);
    const raw = read ? null : await readBoundedBody(request, 262_144);
    let body: unknown;
    try { body = raw ? JSON.parse(new TextDecoder().decode(raw)) as unknown : null; } catch { body = null; }
    const rpc = signedRpc(env);
    if (!rpc) return fail(503);
    const stub = env.OWNER_DO?.get(env.OWNER_DO.idFromName(who.doName)) as { appendFacts?(facts: readonly unknown[]): Promise<number> } | undefined;
    return handlePhoneContext(op, body, { rpc, doName: who.doName, ownerId: who.doName, limiter: env.APP_CONTEXT_RATE_LIMITER, now: Date.now,
      facts: async (facts) => { if (facts.length && stub?.appendFacts) await stub.appendFacts(facts); },
      owner: await phoneContactsOwner(owners, who.doName, await linkCodeHash(sessionIdOf(who.credential)!)) });
  }
  // Device signals (power, app opens, sleep plan) spend their own per-owner budget and are answered by the owner's object, which
  // keeps their receipts and facts. Off, the routes are not there.
  if (DEVICE_SIGNAL_PATHS.has(url.pathname)) {
    if (env.DEVICE_SIGNALS !== '1') return fail(404);
    if (request.method !== 'POST') return fail(405);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-device-signals:${who.doName}` })).success) return fail(429); } catch { return fail(503); }
    const body = await readBoundedBody(request, APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1);
    if (!body) return fail(413);
    const forwarded = new Request(`https://telegram-owner${url.pathname}`, { method: 'POST', body,
      headers: { 'x-waldo-do-name': who.doName, 'x-waldo-app-session-hash': await linkCodeHash(sessionIdOf(who.credential)!), 'content-type': 'application/json' } });
    try { return await owners.get(owners.idFromName(who.doName)).fetch(forwarded); } catch { return fail(503); }
  }
  // Device context spends its own per-owner budget. Off, the routes are not there.
  if (url.pathname === APP_DEVICE_CONTEXT_PATH || url.pathname.startsWith(`${APP_DEVICE_CONTEXT_PATH}/`)) {
    if (env.DEVICE_PLACE !== '1') return fail(404);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-device-context:${who.doName}` })).success) return fail(429); } catch { return fail(503); }
    const secret = env.WALDO_ROUTER_HMAC_SECRET, weather = env.DEVICE_WEATHER === '1' ? weatherKitCredentials(env) : null;
    const owner = env.OWNER_DO?.get(env.OWNER_DO.idFromName(who.doName)) as { appendFacts?(facts: readonly unknown[]): Promise<number> } | undefined;
    return handleAppDeviceContext({ request, url, doName: who.doName, rpc: signedRpc(env), readBody: readBoundedBody, ...(secret ? { moved: () => notifyOwnerPlaceMoved(owners, secret, who.doName) } : {}), ...(secret && env.ARRIVAL_LOOK === '1' ? { arrived: (place: ArrivalPlace) => notifyOwnerPlaceArrived(owners, secret, who.doName, place) } : {}), ...(defer ? { defer } : {}),
      ...(weather && owner?.appendFacts ? { weather: async () => {
        const fact = await placeWeatherFact(weatherPlaceBook(signedRpc(env), who.doName), weatherKit(weather, typeof caches === 'undefined' ? null : cacheApiWeatherCache(caches.default)), Date.now());
        if (fact) await owner.appendFacts!([fact]);
      } } : {}) });
  }
  // The date card's weather spends its own per-owner budget. Without the place and weather switches and the WeatherKit key the
  // route is not there, as get_weather is not offered.
  if (url.pathname === APP_WEATHER_PATH_V1) {
    const credentials = env.DEVICE_PLACE === '1' && env.DEVICE_WEATHER === '1' ? weatherKitCredentials(env) : null;
    if (!credentials) return fail(404);
    if (request.method !== 'GET') return fail(405);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-weather:${who.doName}` })).success) return fail(429); } catch { return fail(503); }
    return handleAppWeather({ book: weatherPlaceBook(signedRpc(env), who.doName), provider: weatherKit(credentials, typeof caches === 'undefined' ? null : cacheApiWeatherCache(caches.default)), now: () => Date.now() });
  }
  if (url.pathname === APP_CHAT_UPLOAD_PATH) return forwardAppUpload(request, { owners, limiter: env.RESPONSIBILITY_RATE_LIMITER, on: env.APP_CHAT_ATTACHMENTS === '1' }, who.doName, await linkCodeHash(sessionIdOf(who.credential)!));
  // The phone's calendar spends its own per-owner budget and is answered by the owner's object, which holds its consent and
  // events. Off, the routes are not there.
  if (url.pathname === APP_DEVICE_CALENDAR_PATH || url.pathname.startsWith(`${APP_DEVICE_CALENDAR_PATH}/`)) {
    if (env.DEVICE_CALENDAR !== '1') return fail(404);
    if (!['GET', 'POST'].includes(request.method)) return fail(405);
    try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `app-device-calendar:${who.doName}` })).success) return fail(429); } catch { return fail(503); }
    const length = request.headers.get('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > DEVICE_CALENDAR_MAX_REQUEST_BYTES_V1)) return fail(413);
    const body = request.method === 'POST' ? await readBoundedBody(request, DEVICE_CALENDAR_MAX_REQUEST_BYTES_V1) : new Uint8Array();
    if (!body) return fail(413);
    const key = request.headers.get('idempotency-key');
    const forwarded = new Request(`https://telegram-owner${url.pathname}`, {
      method: request.method,
      headers: { 'x-waldo-do-name': who.doName, 'x-waldo-app-session-hash': await linkCodeHash(sessionIdOf(who.credential)!), 'content-type': request.headers.get('content-type') ?? '',
        ...(key === null ? {} : { 'idempotency-key': key }) },
      ...(request.method === 'POST' ? { body } : {}),
    });
    try { return await owners.get(owners.idFromName(who.doName)).fetch(forwarded); } catch { return fail(503); }
  }
  // A stop is a control on a message already paid for, so it counts as a read, not a send. Anything but a POST already does.
  const stop = url.pathname.startsWith(`${APP_CHAT_SEND_PATH}/`) && url.pathname.endsWith('/cancel');
  const rating = url.pathname.startsWith(`${APP_CHAT_SEND_PATH}/`) && url.pathname.endsWith(APP_RATING_SUFFIX);
  const linkCode = url.pathname === APP_IMESSAGE_LINK_CODE_PATH;
  const onboarding = APP_ONBOARDING_PATHS.includes(url.pathname);
  const bucket = url.pathname === APP_TODAY_PATH ? 'app-today' : request.method !== 'POST' || stop || linkCode ? 'app-read' : url.pathname === APP_APPROVAL_DECISIONS_PATH ? 'app-approval-decision' : url.pathname === APP_AUTONOMY_CHANGES_PATH ? 'app-autonomy-change' : url.pathname === APP_CALENDAR_PROPOSALS_PATH ? 'app-calendar-proposal' : onboarding ? 'app-onboarding' : url.pathname === `${APP_PATH}/auth/renew` ? 'app-renew' : url.pathname.startsWith(APP_DEVICES_PATH) ? 'app-devices' : url.pathname === APP_DEVICE_TIMEZONE_PATH ? 'app-device-timezone' : url.pathname === APP_DEVICE_FOCUS_PATH ? 'app-device-focus' : 'app-chat-send';
  try { if (!(await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `${bucket}:${who.doName}` })).success) return fail(429); } catch { return fail(503); }

  if (url.pathname === APP_DEVICE_FOCUS_PATH && request.method === 'POST') {
    const body = await readBoundedBody(request, MAX_BODY_BYTES);
    if (!body) return fail(413);
    const forwarded = new Request(`https://telegram-owner${APP_DEVICE_FOCUS_PATH}`, { method: 'POST', body,
      headers: { 'x-waldo-do-name': who.doName, 'x-waldo-app-session-hash': await linkCodeHash(sessionIdOf(who.credential)!), 'content-type': 'application/json' } });
    try { return await owners.get(owners.idFromName(who.doName)).fetch(forwarded); } catch { return fail(503); }
  }
  if (url.pathname === `${APP_PATH}/session`) {
    if (request.method !== 'GET') return fail(405);
    try { return ok(await sessionView(auth, who.doName, who.credential)); } catch { return fail(503); }
  }

  if (linkCode) {
    if (request.method !== 'POST') return fail(405);
    if (!auth.issueProviderLinkCode) return fail(503);
    try {
      // With Photon, each owner texts their own assigned number; an owner not yet enrolled has none.
      // Loaded lazily: this module also runs in plain Node, where the Durable Object classes behind it cannot load.
      const { iMessageNumberView } = await import('./imessage/enrollment');
      const { stepUpGated, appLinkStepUpAction } = await import('./console-step-up');
      if (stepUpGated(appLinkStepUpAction('imessage')) && !await signedIn()) return ok({ error: 'step_up_required', code: 'step_up_required' }, 403);
      const address = (await iMessageNumberView(env as never, who.doName)).number;
      if (!address) return fail(503);
      const code = await auth.issueProviderLinkCode(who.doName, 'imessage');
      if (!code) return fail(503);
      return ok(appIMessageLinkCodeV1Schema.parse({ code, text: `waldo ${code}`, address, send_url: iMessageSendUrl(address, code), expires_in_seconds: 600 }));
    } catch { return fail(503); }
  }

  if (url.pathname === `${APP_PATH}/auth/signout`) {
    if (request.method !== 'POST') return fail(405);
    const sessionId = sessionIdOf(who.credential);
    if (!sessionId) return fail(401);
    let revoked = false;
    // The device's sessions are the one in hand and those a renewal links to it: a turn admitted before a renewal still
    // runs under the earlier one, and a renewal whose answer was lost left a later one holding the device's push.
    try {
      const hash=await linkCodeHash(sessionId); const call=signedRpc(env); if(!call) return fail(503);
      const family=sessionFamily(await auth.listSessions(who.doName),hash);
      for(const session of family) if(!(await fenceSession(env,owners,who.doName,session))) return fail(503);
      for(const session of family){ const push=await call('app_push_revoke_session', `app.push.revoke-session.${who.doName}.${session}`, {p_do_name:who.doName,p_session_hash:session}); if(typeof push!=='number'||!Number.isSafeInteger(push)||push<0)return fail(503); }
      for(const session of family) revoked=await auth.revokeSession(who.doName,session)||revoked;
      if((await auth.listSessions(who.doName)).some(row=>family.includes(row.session)))return fail(503);
      for(const session of family) await fenceSession(env,owners,who.doName,session);
    } catch { return fail(503); }
    return ok({ result: revoked ? 'revoked' : 'already_gone' });
  }

  if (url.pathname === APP_DEVICES_PATH || url.pathname === `${APP_DEVICES_PATH}/register` || url.pathname === `${APP_DEVICES_PATH}/revoke`) {
    return devicesRequest(request, url.pathname, who, signedRpc(env));
  }

  if (url.pathname === `${APP_PATH}/auth/renew`) {
    if (request.method !== 'POST') return fail(405);
    const sessionId = sessionIdOf(who.credential);
    if (!sessionId) return fail(401);
    let credential: string | null;
    try { credential = await auth.renewAppCredential(who.doName, sessionId); } catch { return fail(503); }
    if (!credential) return fail(401);
    try { return ok({ ...await sessionView(auth, who.doName, credential, true), credential }); } catch { return fail(503); }
  }

  // One read for the surfaces outside the app: the owner's own calendar day, approvals and day view, each asked of the Durable
  // Object as this session and build would ask it, on the route's own budget above (app-today), apart from the app's reads.
  if (url.pathname === APP_TODAY_PATH) {
    if (request.method !== 'GET') return fail(405);
    if (url.search) return Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'cache-control': 'no-store' } });
    const contract = request.headers.get(APP_CONTRACT_HEADER), owner = owners.get(owners.idFromName(who.doName));
    const headers = { 'x-waldo-do-name': who.doName, 'x-waldo-app-session-hash': await linkCodeHash(sessionIdOf(who.credential)!), 'x-waldo-app-origin': publicOrigin(env, url),
      ...(appContractHeaderV1Schema.safeParse(contract).success ? { [APP_CONTRACT_HEADER]: contract! } : {}) };
    return appToday((path, signal) => owner.fetch(new Request(`https://telegram-owner${path}`, { headers, signal })));
  }

  const fileRead = url.pathname.startsWith(`${APP_FILES_PATH}/`);
  if (fileRead || url.pathname === APP_CHAT_PATH || url.pathname === APP_CHAT_SEND_PATH || url.pathname.startsWith(`${APP_CHAT_SEND_PATH}/`) || url.pathname === APP_THREADS_PATH || url.pathname.startsWith(`${APP_THREADS_PATH}/`) || url.pathname === `${APP_PATH}/controls` || url.pathname === `${APP_PATH}/actions` || url.pathname.startsWith(`${APP_PATH}/actions/`) || (url.pathname === APP_DEVICE_TIMEZONE_PATH && request.method === 'POST') || url.pathname === APP_APPROVALS_PATH || url.pathname === APP_APPROVAL_DECISIONS_PATH || url.pathname === APP_AUTONOMY_PATH || url.pathname === APP_AUTONOMY_CHANGES_PATH || url.pathname === APP_CALENDAR_DAY_PATH || url.pathname === APP_HOME_CARD_PATH || url.pathname === APP_CALENDAR_PROPOSALS_PATH || url.pathname.startsWith(`${APP_GOOGLE_PICTURE_PATH_V1}/`) || url.pathname === APP_WATCHING_PATH || url.pathname.startsWith(`${APP_WATCHING_PATH}/`) || onboarding || SCREEN_APP_PATHS.includes(url.pathname) || OUTPUT_APP_PATHS.includes(url.pathname)) {
    const sending = url.pathname === APP_CHAT_SEND_PATH;
    if ((rating ? request.method !== 'PUT' : !['GET', 'POST'].includes(request.method)) || ((fileRead || url.pathname === APP_CHAT_PATH || url.pathname === APP_APPROVALS_PATH || url.pathname === APP_AUTONOMY_PATH || url.pathname === APP_CALENDAR_DAY_PATH || url.pathname === APP_HOME_CARD_PATH) && request.method !== 'GET') || ((sending || url.pathname === APP_APPROVAL_DECISIONS_PATH || url.pathname === APP_AUTONOMY_CHANGES_PATH || url.pathname === APP_CALENDAR_PROPOSALS_PATH) && request.method !== 'POST')) return fail(405);
    const mutating = request.method === 'POST' || request.method === 'PUT';
    const maxBytes = APP_SEND_MAX_WIRE_BYTES;
    const length = request.headers.get('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > (sending ? APP_SEND_MAX_WIRE_BYTES : maxBytes))) return fail(413);
    const body=mutating?await readBoundedBody(request,sending?APP_SEND_MAX_WIRE_BYTES:maxBytes):new Uint8Array();if(!body)return fail(413);
    const contract = request.headers.get(APP_CONTRACT_HEADER);
    const forwarded = new Request(`https://telegram-owner${url.pathname}${url.search}`, {
      method: request.method,
      headers: { 'x-waldo-do-name': who.doName, 'x-waldo-app-session-hash': await linkCodeHash(sessionIdOf(who.credential)!), 'x-waldo-app-origin': publicOrigin(env, url), 'content-type': request.headers.get('content-type') ?? 'application/json',
        ...(appContractHeaderV1Schema.safeParse(contract).success ? { [APP_CONTRACT_HEADER]: contract! } : {}),
        ...(url.pathname === APP_SYNC_SOCKET_PATH && request.headers.get('upgrade') ? { upgrade: request.headers.get('upgrade')! } : {}) },
      ...(mutating ? { body: body } : {}),
    });
    try { return await owners.get(owners.idFromName(who.doName)).fetch(forwarded); } catch { return fail(503); }
  }
  return fail(404);
};

// `text` is the row's plain text, or for a reply with none of its own, the fallback text of every approval card presented
// for its run. `parts` is the typed form: that text, plus a part for each approval still live. A reader must ignore any part
// it cannot read and show `text`.
export type AppMessage = AppMessageV1;

// Newest-first immutable row cursor. New arrivals cannot shift an older page. The newest assistant reply
// to a run also carries the approval cards presented for that run.
const NO_CARDS: AppApprovalCards = { live: [], fallbacks: [] };
const shownRow = (entry: ConversationEntry): entry is ConversationEntry & { role: 'user' | 'assistant' } => entry.role === 'user' || entry.role === 'assistant';
const pageWindow = (cursor: string | null, limit: number) => ({
  taken: cursor !== null && /^\d{1,9}$/.test(cursor) ? Number(cursor) : 0, // old consumers can finish an offset page
  size: Math.min(Math.max(Math.trunc(limit) || 20, 1), 50),
  before: cursor?.startsWith('before:') ? cursor.slice(7) : null,
});
// Whether the rows read so far, newest first, are enough for this page: every row newer than it (a reply's cards go on the
// newest reply to its message), the page itself, and one older shown row, which says whether there is a next page.
export const appTranscriptPageRead = (cursor: string | null, limit: number) => {
  const { taken, size, before } = pageWindow(cursor, limit);
  return (newestFirst: readonly ConversationEntry[]): boolean => {
    let found = before === null, older = 0;
    for (const entry of newestFirst) {
      if (!shownRow(entry)) continue;
      if (!found) { found = entry.id === before; continue; }
      if (++older > (before === null ? taken : 0) + size) return true;
    }
    return false;
  };
};
// The rows one page of the transcript shows, oldest first, and where they sit among the rows that can be shown.
const transcriptWindow = (entries: readonly ConversationEntry[], cursor: string | null, limit: number) => {
  const shown = entries.filter(shownRow);
  const { taken, size, before: beforeId } = pageWindow(cursor, limit);
  const before = beforeId !== null ? shown.findIndex(entry => entry.id === beforeId) : -1;
  const end = beforeId !== null ? Math.max(before, 0) : Math.max(shown.length - taken, 0);
  return { shown, start: Math.max(end - size, 0), end };
};
export const appTranscriptPageRows = (entries: readonly ConversationEntry[], cursor: string | null, limit: number): readonly ConversationEntry[] => {
  const { shown, start, end } = transcriptWindow(entries, cursor, limit);
  return shown.slice(start, end);
};
// consoleLink is the one-time console link sent in answer to a message (channels/console-link.ts), shown under the newest reply
// to it and before that reply's receipt line, which stays last.
export const appTranscriptPage = (entries: readonly ConversationEntry[], cursor: string | null, limit: number, cards: (parentId: string) => AppApprovalCards = () => NO_CARDS,
  consoleLink: (parentId: string) => string | null = () => null, rating: (messageId: string) => 'up' | 'down' | undefined = () => undefined,
  memoryUsed: (turnId: string) => readonly Readonly<{ id: string; text: string }>[] | undefined = () => undefined, charts = false,
  healthCharts: (chart: ConversationHealthChart) => ChartSeriesPart | undefined = () => undefined, files = false): Readonly<{ messages: readonly AppMessage[]; next_cursor: string | null }> => {
  const { shown, start, end } = transcriptWindow(entries, cursor, limit);
  const newestReply = new Map(shown.filter(entry => entry.role === 'assistant' && entry.parentId).map(entry => [entry.parentId!, entry.id]));
  const messages = shown.slice(start, end).reverse().map(entry => {
    const newest = entry.parentId && newestReply.get(entry.parentId) === entry.id ? entry.parentId : null;
    const presented = newest ? cards(newest) : NO_CARDS, link = newest ? consoleLink(newest) : null;
    // `text` keeps the receipt line at its end: a reader without the receipt part shows the line in the text, and a reader with the
    // part hides that one line, which the part repeats as its fallback byte for byte. Changing what `text` carries would change
    // what installed builds show, which the additive app.v1 rule forbids.
    // A reader that cannot parse a part shows only `text`, and a decided card is no longer a part, so a reply that presented cards is never textless.
    const stored = entry.appPayload.trim() || !presented.fallbacks.length ? entry.appPayload : presented.fallbacks.join('\n\n');
    const tail = entry.receipt && stored.endsWith(`\n\n${entry.receipt.line}`) ? `\n\n${entry.receipt.line}` : '', body = stored.slice(0, stored.length - tail.length);
    // A card this build cannot read is told in words, after the reply's own words and before its receipt line.
    const withheld = presented.withheld?.length && entry.appPayload.trim() ? [body, ...presented.withheld].join('\n\n') : body;
    // A chart reaches a build below chat=8 as its alt text, in the same place, and so does one that no longer fits the part.
    // A health chart is drawn only from this read's live points (chat=11 and the switch on); without them it is its words.
    const drawn = (entry.charts ?? []).map(chart => ({ chart, part: isHealthChart(chart)
      ? replyChartSeriesPartV1Schema.safeParse(healthCharts(chart))
      : replyChartSeriesPartV1Schema.safeParse({ type: 'chart_series', title: chart.title, unit: chart.unit,
        series: chart.series.map(series => ({ label: series.label, points: [...series.points] })), alt_text: chart.alt_text, fallback_text: chart.alt_text }) }));
    const chartWords = drawn.filter(({ part }) => !charts || !part.success).map(({ chart }) => chart.alt_text).filter(words => words.trim());
    const told = chartWords.length ? [withheld, ...chartWords].filter(Boolean).join('\n\n') : withheld;
    const text = link ? `${told.trim() ? `${told}\n\n` : ''}${link}${tail}` : told === body ? stored : `${told}${tail}`;
    const operation = entry.operation ? [{ type: 'operation' as const, operation_id: entry.operation.id, state: entry.operation.state, message: text }] : [];
    const receipt = entry.receipt ? [{ type: 'receipt' as const, items: [...entry.receipt.items], more: entry.receipt.more, fallback_text: entry.receipt.line }] : [];
    const replies = entry.quickReplies?.length ? [appQuickRepliesPart(entry.quickReplies)].filter(part => part !== null) : [];
    const chartParts = charts ? drawn.flatMap(({ part }) => part.success ? [part.data] : []) : [];
    const rated = entry.role === 'assistant' ? rating(entry.id) : undefined;
    const fileParts = files ? (entry.files ?? []).map(file => ({ type: 'file' as const, file_ref: file.ref, name: file.name, mime: file.mime, bytes: file.bytes, sha256: file.sha256, fallback_text: `${file.name} (PDF)` })) : [];
    const used = entry.role === 'assistant' && entry.parentId ? memoryUsed(entry.parentId) : undefined;
    return { id: entry.id, role: entry.role, text, parts: [{ type: 'text' as const, text }, ...operation, ...presented.live, ...(presented.offers ?? []), ...replies, ...chartParts, ...fileParts, ...receipt], channel: entry.surface, parent_id: entry.parentId,
      ...(entry.createdAt === undefined ? {} : { created_at: entry.createdAt }), ...(rated === undefined ? {} : { rating: rated }), ...(used === undefined ? {} : { memory_used: [...used] }) };
  });
  return { messages, next_cursor: start > 0 ? `before:${shown[start]!.id}` : null };
};

// The owner's stable principal ref, independent of which surface they arrive on.
export const ownerPrincipalRef = (ownerId: string): string => `prn_${ownerId.toLowerCase().replaceAll('-', '')}`;

// App turns reuse the telegram-shaped update pipeline. The owner id the pipeline sees is a stable number derived from the owner's directory name.
export const APP_UPDATE_BASE = 8_000_000_000_000;
export const appSubjectFor = (doName: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < doName.length; i += 1) { hash ^= doName.charCodeAt(i); hash = Math.imul(hash, 16777619) >>> 0; }
  return 7_000_000_000_000 + hash;
};

export const parseAppSend = (raw: string): (import('../../../contracts/src/app/core').AppSendV1 & Readonly<{ clientMessageId: string }>) | null => {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  const parsed = appSendRequestV1Schema.safeParse(value);
  return parsed.success ? { ...parsed.data, clientMessageId: parsed.data.client_message_id } : null;
};
