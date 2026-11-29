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

  it('an owner never asked keeps the stand-in; an answer replaces it', () => {
    const kv = memoryKv();
    expect(healthModelUse(kv, 1_000)).toEqual({ consent: 'unasked', readable: false });
    noteHealthShared(kv, 1_000);
    expect(healthModelUse(kv, 2_000)).toEqual({ consent: 'unasked', readable: true });
    setHealthModelUse(kv, false);
    expect(healthModelUse(kv, 2_000)).toEqual({ consent: 'off', readable: false });
  });
});
