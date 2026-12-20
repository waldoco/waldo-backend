import {
  appPasskeyAddRequestV1Schema, appPasskeyAddResultV1Schema, appPasskeyCreationOptionsV1Schema, appPasskeyListV1Schema, appPasskeyRemoveRequestV1Schema,
  appPasskeyRemoveResultV1Schema, appPasskeySignInOptionsV1Schema, appPasskeySignInRequestV1Schema, APP_PASSKEY_SIGNIN_PATH, APP_PASSKEYS_PATH,
  PASSKEY_CHALLENGE_SECONDS, passkeyCreationOptionsV1Schema, type PasskeyAssertionV1, type PasskeyRegistrationV1,
} from '../../../contracts/src/app/passkeys';
import type { PasskeyDirectory, PasskeyRefusal } from '../identity/passkey-directory';

// Passkey sign-in and the owner's passkeys (contract: app/passkeys.ts). The library checks each WebAuthn answer: the challenge this
// server issued and took once, the relying party, an origin this server accepts (the iPhone app answers as https://<rp id>, an Android
// build as android:apk-key-hash:<its signing key>), the signature against the stored public key, a counter that moves forward, and
// that the phone verified the person (Face ID, a fingerprint, the screen lock). Only a passkey that passes signs anyone in, and the
// session is the one every other sign-in gives. Logs carry codes, never a credential or key.

export type PasskeyEnv = Readonly<{ APP_PASSKEYS?: string; WALDO_PASSKEY_RP_ID?: string; WALDO_PASSKEY_ORIGINS?: string; WALDO_ENVIRONMENT?: string }>;
export type PasskeyConfig = Readonly<{ rpId: string; origins: readonly string[]; environment: string }>;

/** On only with APP_PASSKEYS "1", a relying party and at least one accepted origin; null means every route answers 404. */
export const passkeyConfig = (env: PasskeyEnv): PasskeyConfig | null => {
  const rpId = env.WALDO_PASSKEY_RP_ID?.trim() ?? '';
  const origins = (env.WALDO_PASSKEY_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
  return env.APP_PASSKEYS === '1' && rpId && origins.length ? { rpId, origins, environment: env.WALDO_ENVIRONMENT ?? 'production' } : null;
};

type Verdict = 'ok' | 'limited' | 'unavailable';
export type PasskeySignInDeps = Readonly<{
  directory: PasskeyDirectory;
  /** The IP budget for asking for options. */
  limitOptions(): Promise<Verdict>;
  /** The sign-in throttle every auth route spends, keyed by this credential. */
  admit(credentialKey: string): Promise<Verdict>;
  /** The session every sign-in gives, for the owner the passkey resolved. */
  signIn(doName: string): Promise<Response>;
  random?: (bytes: number) => Uint8Array;
}>;
export type PasskeyOwnerDeps = Readonly<{
  directory: PasskeyDirectory;
  doName: string;
  /** Whether this session signed in within the last two hours. Throws when that cannot be read. */
  signedInRecently(): Promise<boolean>;
  random?: (bytes: number) => Uint8Array;
}>;

const ok = (body: object) => Response.json(body, { headers: { 'cache-control': 'no-store' } });
const refuse = (status: 403 | 409 | 429 | 503, error: 'invalid_request' | 'passkey_refused' | 'challenge_expired' | 'step_up_required' | 'passkey_limit' | 'rate_limited' | 'unavailable') =>
  Response.json({ error }, { status, headers: { 'cache-control': 'no-store', ...(status === 429 ? { 'retry-after': '60' } : {}) } });
const notFound = () => Response.json({ error: 'unavailable' }, { status: 404, headers: { 'cache-control': 'no-store' } });
const notAllowed = () => Response.json({ error: 'unavailable' }, { status: 405, headers: { 'cache-control': 'no-store' } });
const log = (code: string) => console.error(JSON.stringify({ hop: 'app_passkey', ok: false, code }));

export const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)), c => c.charCodeAt(0));
const challengeOf = (random: (bytes: number) => Uint8Array) => base64url(random(32));
const defaultRandom = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
const TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const ALGORITHMS = [-7, -257];
const readBody = async (request: Request): Promise<unknown> => {
  const text = await request.text().catch(() => '');
  if (text.length > 32_768) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
};
const refusalOf = (answer: PasskeyRefusal) =>
  answer.error === 'passkey_limit' ? refuse(409, 'passkey_limit') : answer.error === 'passkey_refused' ? refuse(403, 'passkey_refused') : refuse(403, 'invalid_request');
const isRefusal = (answer: object): answer is PasskeyRefusal => 'error' in answer;

/** POST /app/v1/auth/passkey/options and /verify, before any session exists. Null for any other path. */
export async function handlePasskeySignIn(request: Request, url: URL, config: PasskeyConfig | null, deps: PasskeySignInDeps | null): Promise<Response | null> {
  if (!url.pathname.startsWith(`${APP_PASSKEY_SIGNIN_PATH}/`)) return null;
  if (!config || !deps) return notFound();
  if (request.method !== 'POST') return notAllowed();
  const { directory } = deps;

  if (url.pathname === `${APP_PASSKEY_SIGNIN_PATH}/options`) {
    const gate = await deps.limitOptions();
    if (gate !== 'ok') return gate === 'limited' ? refuse(429, 'rate_limited') : refuse(503, 'unavailable');
    const challenge = challengeOf(deps.random ?? defaultRandom);
    let id: string | null;
    try { id = await directory.signInChallenge(challenge); } catch { return refuse(503, 'unavailable'); }
    if (!id) return refuse(503, 'unavailable');
    return ok(appPasskeySignInOptionsV1Schema.parse({ challenge_id: id, options: { challenge, rpId: config.rpId, timeout: PASSKEY_CHALLENGE_SECONDS * 1000, userVerification: 'required' } }));
  }

  if (url.pathname !== `${APP_PASSKEY_SIGNIN_PATH}/verify`) return notFound();
  const asked = appPasskeySignInRequestV1Schema.safeParse(await readBody(request));
  if (!asked.success) return refuse(403, 'invalid_request');
  const { challenge_id: challengeId, credential } = asked.data;
  const gate = await deps.admit(await sha256Hex(credential.id));
  if (gate !== 'ok') return gate === 'limited' ? refuse(429, 'rate_limited') : refuse(503, 'unavailable');
  let challenge: string | null, found: Awaited<ReturnType<PasskeyDirectory['forSignIn']>>;
  try {
    // Taken first, so a refused answer has spent it too.
    challenge = await directory.takeChallenge(challengeId, 'sign_in', '');
    found = challenge ? await directory.forSignIn(credential.id) : null;
  } catch { return refuse(503, 'unavailable'); }
  if (!challenge) return refuse(403, 'challenge_expired');
  if (!found) { log('unknown_credential'); return refuse(403, 'passkey_refused'); }
  if (credential.response.userHandle !== undefined && credential.response.userHandle !== found.user_handle) { log('user_handle_mismatch'); return refuse(403, 'passkey_refused'); }
  const counter = await checkAssertion(credential, challenge, config, found);
  if (counter === null) return refuse(403, 'passkey_refused');
  let used: boolean;
  try { used = await directory.used(found.id, counter); } catch { return refuse(503, 'unavailable'); }
  if (!used) { log('passkey_gone'); return refuse(403, 'passkey_refused'); }
  return deps.signIn(found.do_name);
}

/** The owner's passkeys under /app/v1/passkeys, for a session already authenticated. Null for any other path. */
export async function handlePasskeys(request: Request, url: URL, config: PasskeyConfig | null, deps: PasskeyOwnerDeps | null): Promise<Response | null> {
  if (url.pathname !== APP_PASSKEYS_PATH && !url.pathname.startsWith(`${APP_PASSKEYS_PATH}/`)) return null;
  if (!config || !deps) return notFound();
  const { directory, doName } = deps;
  const stepUp = async (): Promise<Response | null> => {
    try { return (await deps.signedInRecently()) ? null : refuse(403, 'step_up_required'); } catch { return refuse(503, 'unavailable'); }
  };

  if (url.pathname === APP_PASSKEYS_PATH && request.method === 'GET') {
    let answer: Awaited<ReturnType<PasskeyDirectory['list']>>;
    try { answer = await directory.list(doName); } catch { return refuse(503, 'unavailable'); }
    return isRefusal(answer) ? refusalOf(answer) : ok(appPasskeyListV1Schema.parse(answer));
  }
  if (request.method !== 'POST') return notAllowed();

  if (url.pathname === `${APP_PASSKEYS_PATH}/options`) {
    const stopped = await stepUp();
    if (stopped) return stopped;
    const challenge = challengeOf(deps.random ?? defaultRandom);
    let answer: Awaited<ReturnType<PasskeyDirectory['registerChallenge']>>;
    try { answer = await directory.registerChallenge(doName, challenge); } catch { return refuse(503, 'unavailable'); }
    if (isRefusal(answer)) return refusalOf(answer);
    // The phone shows this name in its passkey list. Outside production it says which server, since every environment shares the domain.
    const account = answer.email || 'Waldo account';
    const name = config.environment === 'production' ? account : `${account} (${config.environment})`;
    const options = passkeyCreationOptionsV1Schema.parse({
      challenge, rp: { id: config.rpId, name: 'Waldo' }, user: { id: answer.user_handle, name, displayName: name },
      pubKeyCredParams: ALGORITHMS.map(alg => ({ type: 'public-key', alg })), timeout: PASSKEY_CHALLENGE_SECONDS * 1000, attestation: 'none',
      excludeCredentials: answer.exclude.map(held => ({ id: held.credential_id, type: 'public-key', transports: held.transports.filter(t => TRANSPORTS.has(t)) })),
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    });
    return ok(appPasskeyCreationOptionsV1Schema.parse({ challenge_id: answer.challenge_id, options }));
  }

  if (url.pathname === APP_PASSKEYS_PATH) {
    const asked = appPasskeyAddRequestV1Schema.safeParse(await readBody(request));
    if (!asked.success) return refuse(403, 'invalid_request');
    const stopped = await stepUp();
    if (stopped) return stopped;
    let challenge: string | null;
    try { challenge = await directory.takeChallenge(asked.data.challenge_id, 'register', doName); } catch { return refuse(503, 'unavailable'); }
    if (!challenge) return refuse(403, 'challenge_expired');
    const made = await checkRegistration(asked.data.credential, challenge, config);
    if (!made) return refuse(403, 'passkey_refused');
    let answer: Awaited<ReturnType<PasskeyDirectory['add']>>;
    try { answer = await directory.add(doName, { ...made, label: asked.data.label ?? 'Passkey' }); } catch { return refuse(503, 'unavailable'); }
    return isRefusal(answer) ? refusalOf(answer) : ok(appPasskeyAddResultV1Schema.parse(answer));
  }

  if (url.pathname === `${APP_PASSKEYS_PATH}/remove`) {
    const asked = appPasskeyRemoveRequestV1Schema.safeParse(await readBody(request));
    if (!asked.success) return refuse(403, 'invalid_request');
    let answer: Awaited<ReturnType<PasskeyDirectory['remove']>>;
    try { answer = await directory.remove(doName, asked.data.id); } catch { return refuse(503, 'unavailable'); }
    return isRefusal(answer) ? refusalOf(answer) : ok(appPasskeyRemoveResultV1Schema.parse(answer));
  }
  return notFound();
}

// The library loads with the first passkey request, so the Worker's startup never pays for it.
const webauthn = () => import('@simplewebauthn/server');

async function checkAssertion(credential: PasskeyAssertionV1, challenge: string, config: PasskeyConfig,
  found: { public_key: string; sign_count: number; transports: string[] }): Promise<number | null> {
  try {
    const { verifyAuthenticationResponse } = await webauthn();
    const result = await verifyAuthenticationResponse({
      response: credential, expectedChallenge: challenge, expectedOrigin: [...config.origins], expectedRPID: config.rpId, requireUserVerification: true,
      credential: { id: credential.id, publicKey: fromBase64url(found.public_key), counter: found.sign_count, transports: found.transports },
    });
    if (!result.verified) { log('assertion_unverified'); return null; }
    return result.authenticationInfo.newCounter;
  } catch {
    log('assertion_refused');
    return null;
  }
}

async function checkRegistration(credential: PasskeyRegistrationV1, challenge: string, config: PasskeyConfig) {
  try {
    const { verifyRegistrationResponse } = await webauthn();
    const result = await verifyRegistrationResponse({
      response: credential, expectedChallenge: challenge, expectedOrigin: [...config.origins], expectedRPID: config.rpId,
      requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!result.verified || !result.registrationInfo.userVerified) { log('registration_unverified'); return null; }
    const { credential: made, credentialBackedUp } = result.registrationInfo;
    return {
      credential_id: made.id, public_key: base64url(made.publicKey), sign_count: made.counter,
      transports: (made.transports ?? credential.response.transports ?? []).filter(t => TRANSPORTS.has(t)), synced: credentialBackedUp,
    };
  } catch {
    log('registration_refused');
    return null;
  }
}
