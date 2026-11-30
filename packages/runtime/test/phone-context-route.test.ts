import { describe, expect, it } from 'vitest';
import type { InboxFactInput } from '@waldo/contracts';
import { handlePhoneContext } from '../src/ingress/phone-context-route';
import { phoneContextConsentChangeV1Schema } from '../../contracts/src/app/contacts-location';

const change = { request_id: 'req-00000002', source: 'health', purpose: 'model_processing', action: 'withdraw', version: 1, expected_epoch: 1 };

const OWN_CONSENTS = [{ source: 'contacts', purpose: 'storage_compute', version: 1, status: 'granted', epoch: 1, granted_at: '2026-11-30T10:00:00.000Z', withdrawn_at: null }];
const world = (answer: unknown, allowed = true) => {
  const calls: string[] = [], facts: InboxFactInput[] = [], owner: string[] = [];
  const deps = { rpc: async (fn: string, _m: string, args: Record<string, string>) => { calls.push(`${fn}:${args.p_payload}`); return answer; }, doName: 'o1', ownerId: 'owner-1',
    limiter: { limit: async () => ({ success: allowed }) }, facts: async (f: readonly InboxFactInput[]) => { facts.push(...f); }, now: () => 7,
    owner: async (op: string, body: string | null) => { owner.push(`${op}:${body ?? ''}`); return Response.json(op === 'consents' ? { consents: OWN_CONSENTS } : { status: 'stored', stored: 1, removed: 0, duplicate: false }); } };
  return { deps, calls, facts, owner };
};
const base = { request_id: 'req-00000001', device_id: 'device-0001', consent_epoch: 1 };

describe('phone context endpoints', () => {
  // Contacts are the owner object's: an upload and a contacts consent change go there as sent, and the retired ledger rows
  // and table are never called.
  it('sends contacts and their consent changes to the owner object, never to the ledger', async () => {
    const w = world({});
    const upload = { ...base, mode: 'full', page: { snapshot_id: 'snap-00000001', index: 0, final: true }, upserts: [{ contact_ref: 'c1', display_name: 'Ana', label: 'Mum', phones: [], emails: ['ana@example.com'] }], removed: [] };
    expect((await handlePhoneContext('contacts', upload, w.deps)).status).toBe(200);
    const grant = { request_id: 'req-00000003', source: 'contacts', purpose: 'storage_compute', action: 'grant', version: 1, expected_epoch: 0 };
    await handlePhoneContext('consent', grant, w.deps);
    expect(w.owner).toEqual([`contacts:${JSON.stringify(upload)}`, `consent:${JSON.stringify(grant)}`]);
    expect([w.calls, w.facts]).toEqual([[], []]);
  });

  it('keeps location consent changes on the ledger', async () => {
    const w = world({ source: 'location', purpose: 'storage_compute', status: 'granted', epoch: 1 });
    await handlePhoneContext('consent', { request_id: 'req-00000004', source: 'location', purpose: 'storage_compute', action: 'grant', version: 1, expected_epoch: 0 }, w.deps);
    expect([w.owner, w.calls.length]).toEqual([[], 1]);
  });

  it('turns named place events into location facts without coordinates', async () => {
    const w = world({ status: 'stored', stored: 2, removed: 0, duplicate: false });
    await handlePhoneContext('location', { ...base, points: [{ at: '2026-11-29T08:00:00Z', latitude: 1, longitude: 2, accuracy_m: 10, change: 'point' }, { at: '2026-11-29T08:30:00Z', latitude: 1, longitude: 2, accuracy_m: 10, place: 'Gym', change: 'arrived' }] }, w.deps);
    expect(w.facts).toEqual([{ dedupe_key: 'location:device-0001:2026-11-29T08:30:00Z', occurred_at: Date.parse('2026-11-29T08:30:00Z'), body: { kind: 'location', place: 'Gym', change: 'arrived' } }]);
    expect(JSON.stringify(w.facts)).not.toContain('latitude');
  });

  it('reads the consent list for the consent screen: contacts from the owner object, location from the ledger', async () => {
    const ledgerLocation = { source: 'location', purpose: 'storage_compute', version: 1, status: 'granted', epoch: 2, granted_at: null, withdrawn_at: null };
    const w = world({ consents: [{ ...ledgerLocation, source: 'contacts', epoch: 9 }, ledgerLocation] });
    const res = await handlePhoneContext('consents', null, w.deps);
    expect([res.status, w.calls, w.owner]).toEqual([200, ['phone_context_consent:{}'], ['consents:']]);
    expect(await res.json()).toEqual({ consents: [...OWN_CONSENTS, ledgerLocation] });
  });

  it('refuses invalid bodies, rate-limited owners and consent refusals', async () => {
    expect((await handlePhoneContext('contacts', { nope: 1 }, world({}).deps)).status).toBe(400);
    expect((await handlePhoneContext('consent', { request_id: 'req-00000001', source: 'contacts', purpose: 'storage_compute', action: 'grant', version: 1, expected_epoch: 0 }, world({}, false).deps)).status).toBe(429);
    const refused = world({ status: 'refused', reason: 'consent_required' });
    const res = await handlePhoneContext('location', { ...base, points: [{ at: '2026-11-29T08:00:00Z', latitude: 1, longitude: 2, accuracy_m: 10, change: 'point' }] }, refused.deps);
    expect([res.status, refused.facts.length]).toEqual([409, 0]);
  });

  it('health is not in this ledger: a health consent change is refused before the database', async () => {
    expect(phoneContextConsentChangeV1Schema.safeParse(change).success).toBe(false);
    const refused = world({});
    expect((await handlePhoneContext('consent', change, refused.deps)).status).toBe(400);
    expect(refused.calls).toEqual([]);
  });
});
