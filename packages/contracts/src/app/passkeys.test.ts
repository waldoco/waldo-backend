import { describe, expect, it } from 'vitest';
import {
  appPasskeyAddRequestV1Schema, appPasskeyErrorV1Schema, appPasskeyListV1Schema, appPasskeyRoutesV1, appPasskeySignInOptionsV1Schema,
  appPasskeySignInRequestV1Schema, appPasskeySignInResultV1Schema, passkeyCreationOptionsV1Schema, PASSKEYS_MAX_PER_OWNER,
} from './passkeys';

// Synthetic values.
const id = 'Ab3_-xY9QwErTyUiOp';
const challengeId = '6f1c2b6e-8a0d-4f7e-9d3c-2b1a0f9e8d7c';
const creation = {
  challenge: 'cmFuZG9tLWNoYWxsZW5nZS1ieXRlcy0zMg', rp: { id: 'heywaldo.in', name: 'Waldo' },
  user: { id: 'dXNlci1oYW5kbGU', name: 'owner@example.invalid', displayName: 'owner@example.invalid' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], timeout: 300_000, attestation: 'none',
  excludeCredentials: [{ id, type: 'public-key', transports: ['internal', 'hybrid'] }],
  authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
};
const registration = {
  id, rawId: id, type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform',
  response: { clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0', attestationObject: 'o2NmbXRkbm9uZQ', transports: ['internal'] },
};
const assertion = {
  id, rawId: id, type: 'public-key', clientExtensionResults: {},
  response: { clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0', authenticatorData: 'SZYN5YgOjGh0NBcP', signature: 'MEUCIQ', userHandle: 'dXNlci1oYW5kbGU' },
};
const h = (c: string) => c.repeat(64);
const session = { state: 'active', session_ref: `sess_${h('a')}`, account_ref: `acct_${h('b')}`, surface: 'app', absolute_expires_at: 1_900_000_000_000 };

describe('passkey contract', () => {
  it('asks for a discoverable passkey the phone must unlock, with no attestation', () => {
    expect(passkeyCreationOptionsV1Schema.safeParse(creation).success).toBe(true);
    for (const bad of [{ ...creation, attestation: 'direct' }, { ...creation, authenticatorSelection: { ...creation.authenticatorSelection, userVerification: 'preferred' } },
      { ...creation, authenticatorSelection: { ...creation.authenticatorSelection, residentKey: 'discouraged' } }]) {
      expect(passkeyCreationOptionsV1Schema.safeParse(bad).success).toBe(false);
    }
  });

  it('signs in without naming any account first', () => {
    const options = { challenge_id: challengeId, options: { challenge: 'cmFuZG9t', rpId: 'heywaldo.in', timeout: 300_000, userVerification: 'required' } };
    expect(appPasskeySignInOptionsV1Schema.safeParse(options).success).toBe(true);
    expect(appPasskeySignInOptionsV1Schema.safeParse({ ...options, options: { ...options.options, allowCredentials: [{ id, type: 'public-key' }] } }).success).toBe(false);
  });

  it('takes the phone\'s answers in WebAuthn JSON, base64url only', () => {
    expect(appPasskeySignInRequestV1Schema.safeParse({ challenge_id: challengeId, credential: assertion }).success).toBe(true);
    expect(appPasskeyAddRequestV1Schema.safeParse({ challenge_id: challengeId, credential: registration, label: 'iPhone' }).success).toBe(true);
    expect(appPasskeySignInRequestV1Schema.safeParse({ challenge_id: challengeId, credential: { ...assertion, response: { ...assertion.response, signature: 'not base64url!' } } }).success).toBe(false);
    expect(appPasskeySignInRequestV1Schema.safeParse({ challenge_id: 'nope', credential: assertion }).success).toBe(false);
    expect(appPasskeyAddRequestV1Schema.safeParse({ challenge_id: challengeId, credential: registration, label: ' ' }).success).toBe(false);
    expect(appPasskeyAddRequestV1Schema.safeParse({ challenge_id: challengeId, credential: { ...registration, extra: 1 } }).success).toBe(false);
  });

  it('answers a passkey sign-in with the same session as the email code', () => {
    expect(appPasskeySignInResultV1Schema.safeParse({ ...session, credential: 'fixture-credential-not-a-secret' }).success).toBe(true);
    expect(appPasskeySignInResultV1Schema.safeParse(session).success).toBe(false);
  });

  it('lists at most the cap, each with only its label, dates and whether it syncs', () => {
    const passkey = { id: challengeId, label: 'iPhone', created_at: '2026-12-12T10:00:00.000Z', last_used_at: null, synced: true };
    expect(appPasskeyListV1Schema.safeParse({ passkeys: [passkey] }).success).toBe(true);
    expect(appPasskeyListV1Schema.safeParse({ passkeys: Array.from({ length: PASSKEYS_MAX_PER_OWNER + 1 }, () => passkey) }).success).toBe(false);
    expect(appPasskeyListV1Schema.safeParse({ passkeys: [{ ...passkey, public_key: 'x' }] }).success).toBe(false);
  });

  it('names its refusals and routes', () => {
    expect(appPasskeyErrorV1Schema.safeParse({ error: 'step_up_required' }).success).toBe(true);
    expect(appPasskeyErrorV1Schema.safeParse({ error: 'wrong_finger' }).success).toBe(false);
    expect(appPasskeyRoutesV1.map(route => `${route.method} ${route.path} ${route.authenticated}`)).toEqual([
      'POST /app/v1/auth/passkey/options false', 'POST /app/v1/auth/passkey/verify false', 'GET /app/v1/passkeys true',
      'POST /app/v1/passkeys/options true', 'POST /app/v1/passkeys true', 'POST /app/v1/passkeys/remove true',
    ]);
  });
});
