import { describe, expect, it } from 'vitest';
import { handleAppHealth } from '../src/channels/app-health';
import { healthModelUse, setHealthModelUse } from '../src/ingress/health-consent';
import { getHealthHandler, healthReadBook } from '../src/tools/live/health';

// One health plane (a fake of the consent rows the signed RPCs read and write), the app route that withdraws, and the next
// turn's health read. Synthetic values only.
const plane = () => {
  const rows = new Map<string, string>([['storage_compute', 'granted'], ['model_processing', 'granted']]);
  const row = (purpose: string) => ({ consent_class: 'health_processing', source: 'apple', purpose, version: 2, status: rows.get(purpose)!, epoch: rows.get(purpose) === 'granted' ? 1 : 2,
    granted_at: '2026-10-01T00:00:00.000Z', withdrawn_at: rows.get(purpose) === 'granted' ? null : '2026-10-13T06:00:00.000Z', deletion_state: 'not_required' });
  const reads: string[] = [];
  const rpc = async (fn: string, _message: string, args: Record<string, string | number>) => {
    if (fn === 'health_consent_list') return { consents: [row('storage_compute'), row('model_processing')] };
    if (fn === 'health_consent_withdraw') { const purpose = JSON.parse(String(args['p_payload'])).purpose as string; rows.set(purpose, 'withdrawn'); return { consent: row(purpose), replayed: false, deletion_routed: false }; }
    if (fn === 'health_series_read') { reads.push(fn); return { access: 'granted', read_at: '2026-10-13T06:00:00.000Z', sources: [{ source: 'apple', consent_epoch: 1, samples: [{ signal: 'resting_heart_rate', day: '2026-10-12', value: 50, start_at: null, end_at: null, timezone: 'UTC', method: null }] }] }; }
    throw new Error(`unexpected ${fn}`);
  };
  return { rpc, reads };
};
const clock = { timezone: 'UTC', now: () => new Date('2026-10-13T06:30:00Z') };
const ask = { signals: ['resting_hr'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' } as never;

describe('a model-use withdrawal stops model use at the next turn', () => {
  it('reads health before; after the owner withdraws in the app, the next turn reads nothing and says consent is withdrawn', async () => {
    const { rpc, reads } = plane();
    const kv = (() => { const map = new Map<string, unknown>(); return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); } }; })();
    setHealthModelUse(kv, true);
    const turn = () => getHealthHandler(healthReadBook(rpc, 'do-x'), clock).handle(ask, {} as never);
    expect(await turn()).toMatchObject({ ok: true, data: { state: 'available' } });
    expect(reads).toHaveLength(1);
    const path = '/app/v1/health/consents/withdraw';
    const body = { request_id: 'withdraw-model-77', source: 'apple', purpose: 'model_processing', expected_epoch: 1 };
    const response = await handleAppHealth({ request: new Request(`https://w.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      url: new URL(`https://w.test${path}`), doName: 'do-x', rpc, readBody: async request => new Uint8Array(await request.arrayBuffer()), healthModelUse: async on => { setHealthModelUse(kv, on); } });
    expect(response.status).toBe(200);
    expect(healthModelUse(kv, Date.now())).toEqual({ consent: 'off', readable: false });
    expect(await turn()).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' } });
    expect(reads).toHaveLength(1);
  });
});
