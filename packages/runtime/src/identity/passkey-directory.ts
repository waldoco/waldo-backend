import { md5Hex } from '../channels/md5';
import { signedRpc, type OwnerDirectoryEnv } from './owner-directory';

// The owner directory's passkey functions (supabase/migrations/20261220090000_waldo_passkeys.sql), each behind the router signature.
// The directory keeps what the Worker relies on; the Worker checks every WebAuthn answer before it calls add or used.

export type PasskeyPurpose = 'sign_in' | 'register';
export type PasskeyRegisterChallenge = { challenge_id: string; user_handle: string; email: string; exclude: { credential_id: string; transports: string[] }[] };
export type PasskeyForSignIn = { id: string; do_name: string; public_key: string; sign_count: number; transports: string[]; user_handle: string };
export type PasskeyKept = { id: string; label: string; created_at: string; last_used_at: string | null; synced: boolean };
export type PasskeyRefusal = { error: 'invalid_request' | 'not_linked' | 'passkey_limit' | 'passkey_refused' };
export type PasskeyAdd = { credential_id: string; public_key: string; sign_count: number; transports: string[]; synced: boolean; label: string };

export type PasskeyDirectory = Readonly<{
  signInChallenge(challenge: string): Promise<string | null>;
  registerChallenge(doName: string, challenge: string): Promise<PasskeyRegisterChallenge | PasskeyRefusal>;
  /** The challenge once, or null when it is unknown, taken, out of time or not this caller's. Taking it deletes it. */
  takeChallenge(id: string, purpose: PasskeyPurpose, doName: string): Promise<string | null>;
  add(doName: string, passkey: PasskeyAdd): Promise<{ passkey: PasskeyKept } | PasskeyRefusal>;
  forSignIn(credentialId: string): Promise<PasskeyForSignIn | null>;
  used(id: string, signCount: number): Promise<boolean>;
  list(doName: string): Promise<{ passkeys: PasskeyKept[] } | PasskeyRefusal>;
  remove(doName: string, id: string): Promise<{ removed: boolean } | PasskeyRefusal>;
}>;

export const passkeyDirectory = (env: OwnerDirectoryEnv, fetcher: typeof fetch = fetch, now = () => Date.now()): PasskeyDirectory | null => {
  const rpc = signedRpc(env, fetcher, now);
  if (!rpc) return null;
  return {
    signInChallenge: async challenge => (await rpc('passkey_sign_in_challenge', `passkey.signin.${challenge}`, { p_challenge: challenge })) as string | null,
    registerChallenge: async (doName, challenge) =>
      (await rpc('passkey_register_challenge', `passkey.register.${doName}.${challenge}`, { p_do_name: doName, p_challenge: challenge })) as PasskeyRegisterChallenge | PasskeyRefusal,
    takeChallenge: async (id, purpose, doName) => {
      const owner = purpose === 'sign_in' ? '' : doName;
      return (await rpc('passkey_take_challenge', `passkey.take.${purpose}.${owner}.${id}`, { p_id: id, p_purpose: purpose, p_do_name: owner })) as string | null;
    },
    add: async (doName, passkey) => {
      const payload = JSON.stringify(passkey);
      return (await rpc('passkey_add', `passkey.add.${doName}.${md5Hex(payload)}`, { p_do_name: doName, p_payload: payload })) as { passkey: PasskeyKept } | PasskeyRefusal;
    },
    forSignIn: async credentialId => (await rpc('passkey_for_sign_in', `passkey.lookup.${credentialId}`, { p_credential_id: credentialId })) as PasskeyForSignIn | null,
    used: async (id, signCount) => (await rpc('passkey_used', `passkey.used.${id}.${signCount}`, { p_id: id, p_sign_count: signCount })) === true,
    list: async doName => (await rpc('passkey_list', `passkey.list.${doName}`, { p_do_name: doName })) as { passkeys: PasskeyKept[] } | PasskeyRefusal,
    remove: async (doName, id) => (await rpc('passkey_remove', `passkey.remove.${doName}.${id}`, { p_do_name: doName, p_id: id })) as { removed: boolean } | PasskeyRefusal,
  };
};
