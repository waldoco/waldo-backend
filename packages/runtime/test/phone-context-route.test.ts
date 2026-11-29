import { describe, expect, it } from 'vitest';
import type { InboxFactInput } from '@waldo/contracts';
import { handlePhoneContext } from '../src/ingress/phone-context-route';
import { phoneContextConsentChangeV1Schema } from '../../contracts/src/app/contacts-location';

const world = (answer: unknown, allowed = true) => {
  const calls: string[] = [], facts: InboxFactInput[] = [];
  const deps = { rpc: async (fn: string, _m: string, args: Record<string, string>) => { calls.push(`${fn}:${args.p_payload}`); return answer; }, doName: 'o1', ownerId: 'owner-1',
    limiter: { limit: async () => ({ success: allowed }) }, facts: async (f: readonly InboxFactInput[]) => { facts.push(...f); }, now: () => 7 };
  return { deps, calls, facts };
};
const base = { request_id: 'req-00000001', device_id: 'device-0001', consent_epoch: 1 };

describe('phone context endpoints', () => {
  it('stores contacts and seeds contact facts; a duplicate seeds nothing', async () => {
    const w = world({ status: 'stored', stored: 1, removed: 0, duplicate: false });
    const res = await handlePhoneContext('contacts', { ...base, mode: 'delta', upserts: [{ contact_ref: 'c1', display_name: 'Ana', phones: [], emails: ['ana@example.com'] }], removed: [] }, w.deps);
    expect(res.status).toBe(200);
    expect(w.calls[0]).toMatch(/^phone_context_upload:.*"source":"contacts"/);
    expect(w.facts.map(f => f.body.kind)).toEqual(['contact']);
    const dup = world({ status: 'stored', stored: 1, removed: 0, duplicate: true });
    await handlePhoneContext('contacts', { ...base, mode: 'delta', upserts: [], removed: [] }, dup.deps);
    expect(dup.facts).toEqual([]);
  });

  it('turns named place events into location facts without coordinates', async () => {
    const w = world({ status: 'stored', stored: 2, removed: 0, duplicate: false });
    await handlePhoneContext('location', { ...base, points: [{ at: '2026-11-29T08:00:00Z', latitude: 1, longitude: 2, accuracy_m: 10, change: 'point' }, { at: '2026-11-29T08:30:00Z', latitude: 1, longitude: 2, accuracy_m: 10, place: 'Gym', change: 'arrived' }] }, w.deps);
    expect(w.facts).toEqual([{ dedupe_key: 'location:device-0001:2026-11-29T08:30:00Z', occurred_at: Date.parse('2026-11-29T08:30:00Z'), body: { kind: 'location', place: 'Gym', change: 'arrived' } }]);
    expect(JSON.stringify(w.facts)).not.toContain('latitude');
  });

  it('reads the consent list for the consent screen', async () => {
    const w = world({ consents: [{ source: 'contacts', purpose: 'storage_compute', version: 1, status: 'granted', epoch: 1, granted_at: null, withdrawn_at: null }] });
    const res = await handlePhoneContext('consents', null, w.deps);
    expect([res.status, w.calls]).toEqual([200, ['phone_context_consent:{}']]);
  });

  it('refuses invalid bodies, rate-limited owners and consent refusals', async () => {
    expect((await handlePhoneContext('contacts', { nope: 1 }, world({}).deps)).status).toBe(400);
    expect((await handlePhoneContext('consent', { request_id: 'req-00000001', source: 'contacts', purpose: 'storage_compute', action: 'grant', version: 1, expected_epoch: 0 }, world({}, false).deps)).status).toBe(429);
    const refused = world({ status: 'refused', reason: 'consent_required' });
    const res = await handlePhoneContext('location', { ...base, points: [{ at: '2026-11-29T08:00:00Z', latitude: 1, longitude: 2, accuracy_m: 10, change: 'point' }] }, refused.deps);
    expect([res.status, refused.facts.length]).toEqual([409, 0]);
  });

  it('health model use rides the same ledger: the owner object learns it from a list or a change, and health has no storage purpose', async () => {
    const seen: boolean[] = [];
    const listed = world({ consents: [{ source: 'health', purpose: 'model_processing', version: 1, status: 'granted', epoch: 1, granted_at: '2026-11-29T08:00:00Z', withdrawn_at: null }] });
    await handlePhoneContext('consents', null, { ...listed.deps, healthModelUse: async on => { seen.push(on); } });
    const none = world({ consents: [] });
    await handlePhoneContext('consents', null, { ...none.deps, healthModelUse: async on => { seen.push(on); } });
    const change = { request_id: 'req-00000002', source: 'health', purpose: 'model_processing', action: 'withdraw', version: 1, expected_epoch: 1 };
    const withdrawn = world({ source: 'health', purpose: 'model_processing', status: 'withdrawn', epoch: 2 });
    await handlePhoneContext('consent', change, { ...withdrawn.deps, healthModelUse: async on => { seen.push(on); } });
    const contacts = world({ source: 'contacts', purpose: 'model_processing', status: 'granted', epoch: 1 });
    await handlePhoneContext('consent', { ...change, source: 'contacts', action: 'grant' }, { ...contacts.deps, healthModelUse: async on => { seen.push(on); } });
    const throwing = world({ source: 'health', purpose: 'model_processing', status: 'granted', epoch: 3 });
    const error = console.error; console.error = () => undefined;
    try { expect((await handlePhoneContext('consent', { ...change, action: 'grant', expected_epoch: 2 }, { ...throwing.deps, healthModelUse: async () => { throw new Error('owner object down'); } })).status).toBe(200); }
    finally { console.error = error; }
    // An owner never asked about health (no row) changes nothing; only an answer does.
    expect(seen).toEqual([true, false]);
    expect(phoneContextConsentChangeV1Schema.safeParse({ ...change, purpose: 'storage_compute' }).success).toBe(false);
    const refused = world({});
    expect((await handlePhoneContext('consent', { ...change, purpose: 'storage_compute' }, refused.deps)).status).toBe(400);
    expect(refused.calls).toEqual([]);
  });
});
