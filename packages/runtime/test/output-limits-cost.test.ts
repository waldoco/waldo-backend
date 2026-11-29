import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { endpointLimit, ENDPOINT_LIMITS_PER_MINUTE } from '../src/output/endpoint-limits';
import { ownerCost } from '../src/output/owner-cost';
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
    const requestSync = vi.fn(async () => 'push' as const), port = phoneSyncPort({ requestSync }, { ...kv(), delete: () => true }, () => T);
    for (let i = 0; i < PHONE_SYNC_PER_HOUR; i += 1) expect(await port.request(['health'])).toBe('push');
    expect(await port.request(['health'])).toBe('rate_limited');
    expect(requestSync).toHaveBeenCalledTimes(PHONE_SYNC_PER_HOUR);
  });
  it('per-owner cost adds by day and role and reads the month against target and ceiling', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('owner-cost')), async (_i, state) => {
      const cost = ownerCost(state.storage.sql);
      cost.add('2026-11-01', 'main', 10); cost.add('2026-11-02', 'main', 6); cost.add('2026-11-02', 'backfill', 1); cost.add('2026-10-30', 'main', 99);
      expect(cost.month('2026-11')).toEqual({ usd: 17, byRole: { main: 16, backfill: 1 }, overTarget: true, atCeiling: false });
      expect(() => cost.add('bad', 'main', 1)).toThrow();
    });
  });
});
