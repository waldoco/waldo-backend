import { describe, expect, it, vi } from 'vitest';
import { appPasskeyCreationOptionsV1Schema, appPasskeySignInOptionsV1Schema } from '../../contracts/src/app/passkeys';
import { base64url, fromBase64url, handlePasskeys, handlePasskeySignIn, passkeyConfig, type PasskeyConfig } from '../src/channels/app-passkeys';
import type { PasskeyDirectory, PasskeyKept } from '../src/identity/passkey-directory';

// A software authenticator: a real P-256 key made here, and WebAuthn answers built byte for byte, so the library's checks run for real.
// Synthetic values throughout.
const RP = 'heywaldo.in';
const IOS_ORIGIN = 'https://heywaldo.in';
const config: PasskeyConfig = { rpId: RP, origins: [IOS_ORIGIN, 'android:apk-key-hash:-sYXRdwJA3hvue3mKpYrOZ9zSPC7b4mbgzJmdZEDO5w'], environment: 'staging' };
const enc = new TextEncoder();
const concat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

// Just enough CBOR for an attestation object and a COSE key: maps, ints, byte and text strings.
const head = (major: number, n: number) => n < 24 ? new Uint8Array([(major << 5) | n]) : n < 256 ? new Uint8Array([(major << 5) | 24, n]) : new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;
const cbor = (value: Cbor): Uint8Array => {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') { const bytes = enc.encode(value); return concat(head(3, bytes.length), bytes); }
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
};
// WebCrypto signs P-256 as r||s; WebAuthn carries it as DER.
const der = (raw: Uint8Array) => {
  const int = (b: Uint8Array) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; const t = b.slice(i); return t[0]! & 0x80 ? concat(new Uint8Array([0]), t) : t; };
  const r = int(raw.slice(0, 32)), s = int(raw.slice(32));
  const body = concat(new Uint8Array([2, r.length]), r, new Uint8Array([2, s.length]), s);
  return concat(new Uint8Array([0x30, body.length]), body);
};

const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10, AT = 0x40;
async function authenticator() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey) as JsonWebKey;
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const id = base64url(credentialId);
  const cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, fromBase64url(jwk.x!)], [-3, fromBase64url(jwk.y!)]]));
  const clientData = (type: string, challenge: string, origin: string) => enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id,
    async register(challenge: string, { origin = IOS_ORIGIN, flags = UP | UV | BE | BS, rp = RP } = {}) {
      const authData = concat(await sha256(enc.encode(rp)), new Uint8Array([flags | AT]), u32(0), new Uint8Array(16), new Uint8Array([0, credentialId.length]), credentialId, cose);
      const attestationObject = cbor(new Map<Cbor, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      return { id, rawId: id, type: 'public-key' as const, clientExtensionResults: {}, authenticatorAttachment: 'platform' as const,
        response: { clientDataJSON: base64url(clientData('webauthn.create', challenge, origin)), attestationObject: base64url(attestationObject), transports: ['internal' as const, 'hybrid' as const] } };
    },
    async assert(challenge: string, { origin = IOS_ORIGIN, flags = UP | UV | BE | BS, counter = 0, userHandle = undefined as string | undefined, tamper = false } = {}) {
      const authData = concat(await sha256(enc.encode(RP)), new Uint8Array([flags]), u32(counter));
      const client = clientData('webauthn.get', challenge, origin);
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, concat(authData, await sha256(client))));
      if (tamper) raw[10] = raw[10]! ^ 0xff;
      return { id, rawId: id, type: 'public-key' as const, clientExtensionResults: {},
        response: { clientDataJSON: base64url(client), authenticatorData: base64url(authData), signature: base64url(der(raw)), ...(userHandle ? { userHandle } : {}) } };
    },
  };
}

// The directory as the migration keeps it: challenges taken once by their owner, a credential held by one passkey.
function directory() {
  const challenges = new Map<string, { challenge: string; purpose: string; owner: string }>();
  const passkeys = new Map<string, { id: string; owner: string; public_key: string; sign_count: number; transports: string[]; synced: boolean; label: string }>();
  let n = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const kept = (p: { id: string; label: string; synced: boolean }): PasskeyKept => ({ id: p.id, label: p.label, created_at: '2026-12-12T10:00:00.000Z', last_used_at: null, synced: p.synced });
  const book: PasskeyDirectory = {
    signInChallenge: async challenge => { const id = uuid(); challenges.set(id, { challenge, purpose: 'sign_in', owner: '' }); return id; },
    registerChallenge: async (doName, challenge) => {
      const id = uuid(); challenges.set(id, { challenge, purpose: 'register', owner: doName });
      return { challenge_id: id, user_handle: `handle-of-${doName}-xxxxxxxxxxxx`, email: 'owner@example.invalid',
        exclude: [...passkeys.entries()].filter(([, p]) => p.owner === doName).map(([credential_id, p]) => ({ credential_id, transports: p.transports })) };
    },
    takeChallenge: async (id, purpose, doName) => {
      const found = challenges.get(id); challenges.delete(id);
      return found && found.purpose === purpose && found.owner === (purpose === 'sign_in' ? '' : doName) ? found.challenge : null;
    },
    add: async (doName, p) => {
      if (passkeys.has(p.credential_id)) return { error: 'passkey_refused' };
      const row = { id: uuid(), owner: doName, ...p }; passkeys.set(p.credential_id, row);
      return { passkey: kept(row) };
    },
    forSignIn: async credentialId => {
      const p = passkeys.get(credentialId);
      return p ? { id: p.id, do_name: p.owner, public_key: p.public_key, sign_count: p.sign_count, transports: p.transports, user_handle: `handle-of-${p.owner}-xxxxxxxxxxxx` } : null;
    },
    used: async (id, count) => { const p = [...passkeys.values()].find(x => x.id === id); if (!p) return false; p.sign_count = Math.max(p.sign_count, count); return true; },
    list: async doName => ({ passkeys: [...passkeys.values()].filter(p => p.owner === doName).map(kept) }),
    remove: async (doName, id) => { const hit = [...passkeys.entries()].find(([, p]) => p.id === id && p.owner === doName); if (hit) passkeys.delete(hit[0]); return { removed: !!hit }; },
  };
  return { book, passkeys, challenges };
}

const post = (path: string, body?: unknown) => new Request(`https://staging.heywaldo.in${path}`, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const get = (path: string) => new Request(`https://staging.heywaldo.in${path}`);
const call = (handler: typeof handlePasskeys | typeof handlePasskeySignIn, request: Request, deps: unknown, cfg: PasskeyConfig | null = config) =>
  (handler as (r: Request, u: URL, c: PasskeyConfig | null, d: unknown) => Promise<Response | null>)(request, new URL(request.url), cfg, deps);

async function owner(book: PasskeyDirectory, recent = true) {
  return { directory: book, doName: 'owner-a', signedInRecently: vi.fn(async () => recent) };
}
async function signInDeps(book: PasskeyDirectory) {
  type Verdict = 'ok' | 'limited' | 'unavailable';
  return { directory: book, limitOptions: vi.fn(async (): Promise<Verdict> => 'ok'), admit: vi.fn(async (_key: string): Promise<Verdict> => 'ok'),
    signIn: vi.fn(async (doName: string) => Response.json({ state: 'active', signed_in: doName })) };
}
async function registered() {
  const dir = directory(), key = await authenticator(), deps = await owner(dir.book);
  const options = appPasskeyCreationOptionsV1Schema.parse(await (await call(handlePasskeys, post('/app/v1/passkeys/options'), deps))!.json());
  const added = await call(handlePasskeys, post('/app/v1/passkeys', { challenge_id: options.challenge_id, credential: await key.register(options.options.challenge), label: 'iPhone' }), deps);
  return { dir, key, deps, options, added: added! };
}
async function signInWith(dir: ReturnType<typeof directory>, make: (challenge: string) => Promise<unknown>) {
  const deps = await signInDeps(dir.book);
  const options = appPasskeySignInOptionsV1Schema.parse(await (await call(handlePasskeySignIn, post('/app/v1/auth/passkey/options'), deps))!.json());
  const answer = await call(handlePasskeySignIn, post('/app/v1/auth/passkey/verify', { challenge_id: options.challenge_id, credential: await make(options.options.challenge) }), deps);
  return { deps, options, answer: answer!, body: await answer!.clone().json() as Record<string, unknown> };
}

describe('passkey config', () => {
  it('is on only with the switch, a relying party and an origin', () => {
    expect(passkeyConfig({ APP_PASSKEYS: '1', WALDO_PASSKEY_RP_ID: RP, WALDO_PASSKEY_ORIGINS: `${IOS_ORIGIN}, android:apk-key-hash:x`, WALDO_ENVIRONMENT: 'staging' }))
      .toEqual({ rpId: RP, origins: [IOS_ORIGIN, 'android:apk-key-hash:x'], environment: 'staging' });
    expect(passkeyConfig({ APP_PASSKEYS: '0', WALDO_PASSKEY_RP_ID: RP, WALDO_PASSKEY_ORIGINS: IOS_ORIGIN })).toBeNull();
    expect(passkeyConfig({ APP_PASSKEYS: '1', WALDO_PASSKEY_RP_ID: RP, WALDO_PASSKEY_ORIGINS: '' })).toBeNull();
  });

  it('answers 404 on every route when off, and leaves other paths alone', async () => {
    const dir = directory();
    expect((await call(handlePasskeySignIn, post('/app/v1/auth/passkey/options'), await signInDeps(dir.book), null))!.status).toBe(404);
    expect((await call(handlePasskeys, get('/app/v1/passkeys'), await owner(dir.book), null))!.status).toBe(404);
    expect(await call(handlePasskeys, get('/app/v1/session'), await owner(dir.book))).toBeNull();
    expect(await call(handlePasskeySignIn, post('/app/v1/auth/verify'), await signInDeps(dir.book))).toBeNull();
  });
});

describe('adding a passkey', () => {
  it('asks the phone for a passkey it must unlock, named for this server, and keeps the verified key', async () => {
    const { dir, options, added } = await registered();
    expect(options.options).toMatchObject({ rp: { id: RP, name: 'Waldo' }, user: { name: 'owner@example.invalid (staging)', id: 'handle-of-owner-a-xxxxxxxxxxxx' }, attestation: 'none' });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ passkey: { label: 'iPhone', synced: true, last_used_at: null } });
    const [kept] = [...dir.passkeys.values()];
    expect(kept).toMatchObject({ owner: 'owner-a', sign_count: 0, transports: ['internal', 'hybrid'], synced: true });
    expect(kept!.public_key).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('needs a recent sign-in, to ask and to add', async () => {
    const dir = directory(), stale = await owner(dir.book, false);
    expect(await (await call(handlePasskeys, post('/app/v1/passkeys/options'), stale))!.json()).toEqual({ error: 'step_up_required' });
    const fresh = await owner(dir.book);
    const options = await (await call(handlePasskeys, post('/app/v1/passkeys/options'), fresh))!.json() as { challenge_id: string; options: { challenge: string } };
    const key = await authenticator();
    const answer = await call(handlePasskeys, post('/app/v1/passkeys', { challenge_id: options.challenge_id, credential: await key.register(options.options.challenge) }), stale);
    expect(answer!.status).toBe(403);
    expect(dir.passkeys.size).toBe(0);
  });

  it('refuses an answer from another origin or domain, or one the phone did not unlock, and spends the challenge', async () => {
    for (const bad of [{ origin: 'https://evil.example' }, { rp: 'evil.example' }, { flags: UP }]) {
      const dir = directory(), deps = await owner(dir.book), key = await authenticator();
      const options = await (await call(handlePasskeys, post('/app/v1/passkeys/options'), deps))!.json() as { challenge_id: string; options: { challenge: string } };
      const answer = await call(handlePasskeys, post('/app/v1/passkeys', { challenge_id: options.challenge_id, credential: await key.register(options.options.challenge, bad) }), deps);
      expect({ bad, error: (await answer!.json() as { error: string }).error }).toEqual({ bad, error: 'passkey_refused' });
      expect(dir.passkeys.size).toBe(0);
      expect(dir.challenges.size).toBe(0);
    }
  });

  it('takes a challenge once, and only for the owner it was issued to', async () => {
    const dir = directory(), key = await authenticator();
    const options = await (await call(handlePasskeys, post('/app/v1/passkeys/options'), await owner(dir.book)))!.json() as { challenge_id: string; options: { challenge: string } };
    const other = { directory: dir.book, doName: 'owner-b', signedInRecently: async () => true };
    const answer = await call(handlePasskeys, post('/app/v1/passkeys', { challenge_id: options.challenge_id, credential: await key.register(options.options.challenge) }), other);
    expect(await answer!.json()).toEqual({ error: 'challenge_expired' });
  });

  it('lists and removes the owner\'s own passkeys only', async () => {
    const { dir, deps } = await registered();
    const listed = await (await call(handlePasskeys, get('/app/v1/passkeys'), deps))!.json() as { passkeys: { id: string }[] };
    expect(listed.passkeys).toHaveLength(1);
    const other = { directory: dir.book, doName: 'owner-b', signedInRecently: async () => true };
    expect(await (await call(handlePasskeys, post('/app/v1/passkeys/remove', { id: listed.passkeys[0]!.id }), other))!.json()).toEqual({ removed: false });
    expect(await (await call(handlePasskeys, post('/app/v1/passkeys/remove', { id: listed.passkeys[0]!.id }), deps))!.json()).toEqual({ removed: true });
    expect(dir.passkeys.size).toBe(0);
  });
});

describe('signing in with a passkey', () => {
  it('signs the owner in with the session every sign-in gives, and records the use', async () => {
    const { dir, key } = await registered();
    const { deps, answer, body } = await signInWith(dir, challenge => key.assert(challenge, { counter: 3, userHandle: 'handle-of-owner-a-xxxxxxxxxxxx' }));
    expect(answer.status).toBe(200);
    expect(body).toEqual({ state: 'active', signed_in: 'owner-a' });
    expect(deps.signIn).toHaveBeenCalledWith('owner-a');
    expect([...dir.passkeys.values()][0]!.sign_count).toBe(3);
    expect(deps.admit).toHaveBeenCalledTimes(1);
  });

  it('works from an Android build signed with the accepted key, and from no other', async () => {
    const { dir, key } = await registered();
    expect((await signInWith(dir, c => key.assert(c, { origin: config.origins[1]! }))).body).toMatchObject({ signed_in: 'owner-a' });
    expect((await signInWith(dir, c => key.assert(c, { origin: 'android:apk-key-hash:someone-elses-key' }))).body).toEqual({ error: 'passkey_refused' });
  });

  it('refuses a forged signature, a phone that skipped Face ID or the fingerprint, and a counter that went back', async () => {
    const { dir, key } = await registered();
    await signInWith(dir, c => key.assert(c, { counter: 10 }));
    for (const bad of [{ tamper: true, counter: 11 }, { flags: UP, counter: 12 }, { counter: 4 }]) {
      const { deps, body } = await signInWith(dir, c => key.assert(c, bad));
      expect({ bad, body }).toEqual({ bad, body: { error: 'passkey_refused' } });
      expect(deps.signIn).not.toHaveBeenCalled();
    }
  });

  it('refuses a passkey this server does not know, or one that names another account', async () => {
    const { dir, key } = await registered();
    const stranger = await authenticator();
    expect((await signInWith(dir, c => stranger.assert(c))).body).toEqual({ error: 'passkey_refused' });
    expect((await signInWith(dir, c => key.assert(c, { userHandle: 'handle-of-owner-b-xxxxxxxxxxxx' }))).body).toEqual({ error: 'passkey_refused' });
  });

  it('spends the challenge on the first answer, right or wrong', async () => {
    const { dir, key } = await registered();
    const deps = await signInDeps(dir.book);
    const options = await (await call(handlePasskeySignIn, post('/app/v1/auth/passkey/options'), deps))!.json() as { challenge_id: string; options: { challenge: string } };
    await call(handlePasskeySignIn, post('/app/v1/auth/passkey/verify', { challenge_id: options.challenge_id, credential: await key.assert(options.options.challenge, { tamper: true }) }), deps);
    const again = await call(handlePasskeySignIn, post('/app/v1/auth/passkey/verify', { challenge_id: options.challenge_id, credential: await key.assert(options.options.challenge) }), deps);
    expect(await again!.json()).toEqual({ error: 'challenge_expired' });
    expect(deps.signIn).not.toHaveBeenCalled();
  });

  it('is throttled like every sign-in, and refuses a body outside the contract before any lookup', async () => {
    const dir = directory(), deps = await signInDeps(dir.book);
    deps.limitOptions.mockResolvedValueOnce('limited');
    expect((await call(handlePasskeySignIn, post('/app/v1/auth/passkey/options'), deps))!.status).toBe(429);
    expect(await (await call(handlePasskeySignIn, post('/app/v1/auth/passkey/verify', { challenge_id: 'x' }), deps))!.json()).toEqual({ error: 'invalid_request' });
    expect(deps.admit).not.toHaveBeenCalled();
    deps.admit.mockResolvedValueOnce('limited');
    const key = await authenticator();
    const options = await (await call(handlePasskeySignIn, post('/app/v1/auth/passkey/options'), deps))!.json() as { challenge_id: string; options: { challenge: string } };
    expect((await call(handlePasskeySignIn, post('/app/v1/auth/passkey/verify', { challenge_id: options.challenge_id, credential: await key.assert(options.options.challenge) }), deps))!.status).toBe(429);
  });
});
