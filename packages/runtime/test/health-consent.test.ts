import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAppHealth } from '../src/channels/app-health';
import { healthModelUse, setHealthModelUse } from '../src/ingress/health-consent';
import { noteHealthShared } from '../src/tools/loaded';

const memoryKv = () => { const map = new Map<string, unknown>(); return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); } }; };
const withdraw = { request_id: 'withdraw-model-01', source: 'apple', purpose: 'model_processing', expected_epoch: 1 };
const changed = { consent: { consent_class: 'health_processing', source: 'apple', purpose: 'model_processing', status: 'withdrawn', version: 2, epoch: 2, granted_at: '2026-10-10T08:00:00.000Z', withdrawn_at: '2026-10-10T09:00:00.000Z', deletion_state: 'not_required' }, replayed: false, deletion_routed: false };
let answers: unknown[] = [];
beforeEach(() => { answers = []; });
afterEach(() => { vi.restoreAllMocks(); });
const route = (kv: ReturnType<typeof memoryKv>, path: string, body: unknown) => handleAppHealth({
  request: new Request(`https://w.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), url: new URL(`https://w.test${path}`),
  doName: 'o1', rpc: async () => answers.shift() ?? {}, readBody: async request => new Uint8Array(await request.arrayBuffer()),
  healthModelUse: async on => { setHealthModelUse(kv, on); },
});

describe('health model use, from the health plane only', () => {
  it('a model-use withdrawal through the health plane turns every health read off, even when the database then fails', async () => {
    const kv = memoryKv();
    setHealthModelUse(kv, true);
    answers = [changed, { consents: [changed.consent] }];
    expect((await route(kv, '/app/v1/health/consents/withdraw', withdraw)).status).toBe(200);
    expect(healthModelUse(kv, 0)).toEqual({ consent: 'off', readable: false });
    setHealthModelUse(kv, true);
    answers = [null];
    expect((await route(kv, '/app/v1/health/consents/withdraw', withdraw)).status).not.toBe(200);
    expect(healthModelUse(kv, 0).readable).toBe(false);
  });

  it('never asked is off, whatever body data the app shared lately; yes is on; no is off; a yes revoked is off', () => {
    const DAY = 86_400_000;
    // Never asked: off, even with health seen a moment ago (the 3-day stand-in is gone).
    const unasked = memoryKv();
    noteHealthShared(unasked, 1_000);
    expect(healthModelUse(unasked, 2_000)).toEqual({ consent: 'unasked', readable: false });
    expect(healthModelUse(unasked, 5 * DAY)).toEqual({ consent: 'unasked', readable: false });
    // Yes: on, however long since health was last seen.
    const yes = memoryKv();
    setHealthModelUse(yes, true);
    expect(healthModelUse(yes, 30 * DAY)).toEqual({ consent: 'on', readable: true });
    // No: off.
    const no = memoryKv();
    setHealthModelUse(no, false);
    noteHealthShared(no, 1_000);
    expect(healthModelUse(no, 2_000)).toEqual({ consent: 'off', readable: false });
    // Revoked: a yes taken back is off at the next read.
    const revoked = memoryKv();
    setHealthModelUse(revoked, true);
    expect(healthModelUse(revoked, 1_000).readable).toBe(true);
    setHealthModelUse(revoked, false);
    expect(healthModelUse(revoked, 1_001)).toEqual({ consent: 'off', readable: false });
  });
});
