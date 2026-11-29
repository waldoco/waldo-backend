import { describe, expect, it } from 'vitest';
import type { InboxFactInput } from '@waldo/contracts';
import { handlePhoneContext } from '../src/ingress/phone-context-route';
import { phoneContextConsentChangeV1Schema } from '../../contracts/src/app/contacts-location';
import { healthModelUse, setHealthModelUse } from '../src/ingress/health-consent';
import { noteHealthShared } from '../src/tools/loaded';

const memoryKv = () => { const map = new Map<string, unknown>(); return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); } }; };
const change = { request_id: 'req-00000002', source: 'health', purpose: 'model_processing', action: 'withdraw', version: 1, expected_epoch: 1 };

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
    const use = async (on: boolean) => { seen.push(on); };
    const row = (status: string) => ({ source: 'health', purpose: 'model_processing', version: 1, status, epoch: 1, granted_at: '2026-11-29T08:00:00Z', withdrawn_at: null });
    await handlePhoneContext('consents', null, { ...world({ consents: [row('granted')] }).deps, healthModelUse: use });
    await handlePhoneContext('consents', null, { ...world({ consents: [] }).deps, healthModelUse: use });
    await handlePhoneContext('consents', null, { ...world({ consents: [row('withdrawn')] }).deps, healthModelUse: use });
    await handlePhoneContext('consent', { ...change, source: 'contacts', action: 'grant' }, { ...world({ source: 'contacts', purpose: 'model_processing', status: 'granted', epoch: 1 }).deps, healthModelUse: use });
    // An owner never asked (no row) and a contacts change copy nothing; only a health answer does.
    expect(seen).toEqual([true, false]);
    expect(phoneContextConsentChangeV1Schema.safeParse({ ...change, purpose: 'storage_compute' }).success).toBe(false);
    const refused = world({});
    expect((await handlePhoneContext('consent', { ...change, purpose: 'storage_compute' }, refused.deps)).status).toBe(400);
    expect(refused.calls).toEqual([]);
  });

  it('a withdrawal fails closed: the owner object turns health off before the ledger, and a failure there withdraws nothing', async () => {
    const kv = memoryKv();
    setHealthModelUse(kv, true);
    const down = world({ source: 'health', purpose: 'model_processing', status: 'withdrawn', epoch: 2 });
    const failed = await handlePhoneContext('consent', change, { ...down.deps, healthModelUse: async () => { throw new Error('owner object down'); } });
    expect([failed.status, down.calls]).toEqual([503, []]);
    expect(healthModelUse(kv, 0)).toEqual({ consent: 'on', readable: true });
    // The owner object took the withdrawal and the ledger then failed: health is off for the loop regardless.
    const ledgerDown = world(null);
    const deps = { ...ledgerDown.deps, rpc: async () => { throw new Error('ledger down'); }, healthModelUse: async (on: boolean) => { setHealthModelUse(kv, on); } };
    expect((await handlePhoneContext('consent', change, deps)).status).toBe(503);
    expect(healthModelUse(kv, 0)).toEqual({ consent: 'off', readable: false });
    // A grant whose copy fails still answers the app: it only leaves health off.
    const granted = world({ source: 'health', purpose: 'model_processing', status: 'granted', epoch: 3 });
    const error = console.error; console.error = () => undefined;
    try { expect((await handlePhoneContext('consent', { ...change, action: 'grant', expected_epoch: 2 }, { ...granted.deps, healthModelUse: async () => { throw new Error('down'); } })).status).toBe(200); }
    finally { console.error = error; }
    expect(healthModelUse(kv, 0).readable).toBe(false);
    // A consent read that reports health withdrawn must land its copy, or the read fails.
    const listed = world({ consents: [{ source: 'health', purpose: 'model_processing', version: 1, status: 'withdrawn', epoch: 2, granted_at: null, withdrawn_at: '2026-11-29T09:00:00Z' }] });
    expect((await handlePhoneContext('consents', null, { ...listed.deps, healthModelUse: async () => { throw new Error('down'); } })).status).toBe(503);
  });

  it('an owner never asked keeps the stand-in; an answer replaces it', () => {
    const kv = memoryKv();
    expect(healthModelUse(kv, 1_000)).toEqual({ consent: 'unasked', readable: false });
    noteHealthShared(kv, 1_000);
    expect(healthModelUse(kv, 2_000)).toEqual({ consent: 'unasked', readable: true });
    setHealthModelUse(kv, false);
    expect(healthModelUse(kv, 2_000)).toEqual({ consent: 'off', readable: false });
  });
});
