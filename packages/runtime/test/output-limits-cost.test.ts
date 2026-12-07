import { describe, expect, it, vi } from 'vitest';
import { endpointLimit, ENDPOINT_LIMITS_PER_MINUTE } from '../src/output/endpoint-limits';
import { PHONE_SYNC_PER_HOUR, phoneSyncPort } from '../src/output/live-sync';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const kv = () => { const d = new Map<string, unknown>(); return { get: <V,>(k: string) => d.get(k) as V | undefined, put: (k: string, v: unknown) => { d.set(k, v); } }; };

describe('rate limits and cost', () => {
  it('an endpoint refuses past its minute limit with Retry-After, then allows again', () => {
    const store = kv();
    for (let i = 0; i < ENDPOINT_LIMITS_PER_MINUTE.sync_connect; i += 1) expect(endpointLimit(store, 'sync_connect', T + i).ok).toBe(true);
    expect(endpointLimit(store, 'sync_connect', T + 100)).toEqual({ ok: false, retryAfterS: 60 });
    expect(endpointLimit(store, 'card_action', T + 100).ok).toBe(true);
    expect(endpointLimit(store, 'sync_connect', T + 60_001).ok).toBe(true);
  });
  it('the model\'s phone-sync asks are capped per hour', async () => {
    let seq = 0;
    const sendSync = vi.fn(async () => ({ route: 'push' as const, seq: seq += 1 })), port = phoneSyncPort({ sendSync }, { ...kv(), delete: () => true }, () => T);
    for (let i = 0; i < PHONE_SYNC_PER_HOUR; i += 1) expect(await port.request(['health_ingest'])).toMatchObject({ route: 'push' });
    expect(await port.request(['health_ingest'])).toEqual({ route: 'rate_limited', request_id: null });
    expect(sendSync).toHaveBeenCalledTimes(PHONE_SYNC_PER_HOUR);
  });
});
