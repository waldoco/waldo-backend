import { z } from 'zod';
import { appSessionV1Schema } from './core';

// Passkeys: an optional way to sign in to the app, beside the email code and Apple or Google. The phone keeps the private key and
// unlocks it with Face ID, Touch ID, a fingerprint or the screen lock; the face or fingerprint never leaves the phone. Waldo keeps the
// public key, a use counter, a label and when it was made and last used, and nothing else.
//
// - Adding one needs a session that signed in within the last two hours (403 step_up_required otherwise), so a session that was taken
//   cannot add a way back in. An owner keeps at most PASSKEYS_MAX_PER_OWNER.
// - Signing in with one gives the same session /auth/verify gives. Every other way to sign in keeps working; removing every passkey
//   changes nothing else.
// - A challenge is good for PASSKEY_CHALLENGE_SECONDS and is used once, whether or not the answer to it passes.
// - Passkeys belong to the server's relying party (the domain in the options, heywaldo.in) and are kept per environment: a passkey made
//   against staging does not sign in to production. Deleting the account deletes its passkeys.
// - A Worker with passkeys off answers 404 on every route below; the app then never offers them.
export const PASSKEY_CHALLENGE_SECONDS = 5 * 60;
export const PASSKEYS_MAX_PER_OWNER = 10;

const b64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const challengeId = z.uuid();
const passkeyTransport = z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const credentialDescriptor = z.strictObject({ id: b64url(1366), type: z.literal('public-key'), transports: z.array(passkeyTransport).max(7).optional() });

// What the server asks the phone, in the WebAuthn JSON form both iOS and Android take. ES256 first, then RS256.
export const passkeyCreationOptionsV1Schema = z.strictObject({
  challenge: b64url(128),
  rp: z.strictObject({ id: z.string().min(1).max(253), name: z.string().min(1).max(64) }),
  user: z.strictObject({ id: b64url(128), name: z.string().min(1).max(254), displayName: z.string().min(1).max(254) }),
  pubKeyCredParams: z.array(z.strictObject({ type: z.literal('public-key'), alg: z.int() })).min(1).max(4),
  timeout: z.int().positive(),
  attestation: z.literal('none'),
  excludeCredentials: z.array(credentialDescriptor).max(PASSKEYS_MAX_PER_OWNER),
  authenticatorSelection: z.strictObject({ residentKey: z.literal('required'), requireResidentKey: z.literal(true), userVerification: z.literal('required') }),
});
// No allowCredentials: the phone offers the passkeys it holds for the domain, so the app never names an account before sign-in.
export const passkeyRequestOptionsV1Schema = z.strictObject({
  challenge: b64url(128),
  rpId: z.string().min(1).max(253),
  timeout: z.int().positive(),
  userVerification: z.literal('required'),
});

// What the phone answers, in the same JSON form. Byte fields are base64url.
const clientExtensionResults = z.record(z.string(), z.unknown()).refine(value => JSON.stringify(value).length <= 2048, { error: 'extension results too large' });
export const passkeyRegistrationV1Schema = z.strictObject({
  id: b64url(1366),
  rawId: b64url(1366),
  type: z.literal('public-key'),
  response: z.strictObject({
    clientDataJSON: b64url(8192),
    attestationObject: b64url(16_384),
    transports: z.array(passkeyTransport).max(7).optional(),
    authenticatorData: b64url(8192).optional(),
    publicKey: b64url(4096).optional(),
    publicKeyAlgorithm: z.int().optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults,
});
export const passkeyAssertionV1Schema = z.strictObject({
  id: b64url(1366),
  rawId: b64url(1366),
  type: z.literal('public-key'),
  response: z.strictObject({
    clientDataJSON: b64url(8192),
    authenticatorData: b64url(8192),
    signature: b64url(2048),
    userHandle: b64url(128).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults,
});

// Signing in. The options route takes no body; the verify route answers with a session, exactly as /auth/verify does.
export const appPasskeySignInOptionsV1Schema = z.strictObject({ challenge_id: challengeId, options: passkeyRequestOptionsV1Schema });
export const appPasskeySignInRequestV1Schema = z.strictObject({ challenge_id: challengeId, credential: passkeyAssertionV1Schema });
export const appPasskeySignInResultV1Schema = appSessionV1Schema.extend({ credential: z.string().min(20).max(512) });

// The owner's passkeys. label is the owner's own name for it, or the phone's name for itself when the app sends none.
export const passkeyLabelV1Schema = z.string().trim().min(1).max(64);
export const appPasskeyV1Schema = z.strictObject({
  id: z.uuid(),
  label: passkeyLabelV1Schema,
  created_at: z.iso.datetime(),
  last_used_at: z.iso.datetime().nullable(),
  // Whether the phone backs it up to the owner's other devices (iCloud Keychain, Google Password Manager).
  synced: z.boolean(),
});
export const appPasskeyListV1Schema = z.strictObject({ passkeys: z.array(appPasskeyV1Schema).max(PASSKEYS_MAX_PER_OWNER) });
export const appPasskeyCreationOptionsV1Schema = z.strictObject({ challenge_id: challengeId, options: passkeyCreationOptionsV1Schema });
export const appPasskeyAddRequestV1Schema = z.strictObject({ challenge_id: challengeId, credential: passkeyRegistrationV1Schema, label: passkeyLabelV1Schema.optional() });
export const appPasskeyAddResultV1Schema = z.strictObject({ passkey: appPasskeyV1Schema });
export const appPasskeyRemoveRequestV1Schema = z.strictObject({ id: z.uuid() });
// removed false: there was no such passkey for this owner, which leaves the list as it was.
export const appPasskeyRemoveResultV1Schema = z.strictObject({ removed: z.boolean() });

// The `error` a passkey route answers a refusal with. 403 passkey_refused: the answer did not prove a passkey this server knows
// (wrong domain, signature, challenge, or a passkey that was removed). 403 challenge_expired: the challenge was used, ran out or is
// unknown; ask for new options. 403 step_up_required: sign in again (any way) before adding a passkey. 409 passkey_limit: the owner
// has PASSKEYS_MAX_PER_OWNER already. 403 invalid_request, 429 rate_limited and 503 unavailable as on the other auth routes.
export const appPasskeyErrorV1Schema = z.strictObject({
  error: z.enum(['invalid_request', 'passkey_refused', 'challenge_expired', 'step_up_required', 'passkey_limit', 'rate_limited', 'unavailable']),
});

export const APP_PASSKEY_SIGNIN_PATH = '/app/v1/auth/passkey' as const;
export const APP_PASSKEYS_PATH = '/app/v1/passkeys' as const;
export const appPasskeyRoutesV1 = [
  { method: 'POST', path: `${APP_PASSKEY_SIGNIN_PATH}/options`, response: appPasskeySignInOptionsV1Schema, authenticated: false, success_status: 200 },
  { method: 'POST', path: `${APP_PASSKEY_SIGNIN_PATH}/verify`, request: appPasskeySignInRequestV1Schema, response: appPasskeySignInResultV1Schema, authenticated: false, success_status: 200, max_request_bytes: 32_768 },
  { method: 'GET', path: APP_PASSKEYS_PATH, response: appPasskeyListV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: `${APP_PASSKEYS_PATH}/options`, response: appPasskeyCreationOptionsV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: APP_PASSKEYS_PATH, request: appPasskeyAddRequestV1Schema, response: appPasskeyAddResultV1Schema, authenticated: true, success_status: 200, max_request_bytes: 32_768 },
  { method: 'POST', path: `${APP_PASSKEYS_PATH}/remove`, request: appPasskeyRemoveRequestV1Schema, response: appPasskeyRemoveResultV1Schema, authenticated: true, success_status: 200 },
] as const;

export type AppPasskeyV1 = z.infer<typeof appPasskeyV1Schema>;
export type PasskeyCreationOptionsV1 = z.infer<typeof passkeyCreationOptionsV1Schema>;
export type PasskeyRequestOptionsV1 = z.infer<typeof passkeyRequestOptionsV1Schema>;
export type PasskeyRegistrationV1 = z.infer<typeof passkeyRegistrationV1Schema>;
export type PasskeyAssertionV1 = z.infer<typeof passkeyAssertionV1Schema>;
