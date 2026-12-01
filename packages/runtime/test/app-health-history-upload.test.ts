import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleApp } from '../src/channels/app-api';
import type { ConsoleAuth } from '../src/identity/console-auth';

const CREDENTIAL = `owner-1.${'a'.repeat(32)}.sig`;
const auth = { readAppCredential: async (credential: string) => (credential === CREDENTIAL ? 'owner-1' : null) } as unknown as ConsoleAuth;
const facts: { dedupe_key: string; occurred_at?: number; body: Record<string, unknown> }[] = [];
const env = () => ({
  OWNER_DO: { idFromName: (n: string) => n, get: () => ({ appendFacts: async (f: typeof facts) => { const fresh = f.filter(x => !facts.some(y => y.dedupe_key === x.dedupe_key)); facts.push(...fresh); return fresh.length; } }) },
  RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: true }) },
  SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'fictional-public-key', WALDO_ROUTER_HMAC_SECRET: 'fictional-router-secret-00000000000000000',
}) as never;
const rpcs: { fn: string; payload: Record<string, unknown> }[] = [];
let answers: Record<string, unknown> = {};
beforeEach(() => {
  rpcs.length = 0; facts.length = 0; answers = {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const fn = url.split('/rpc/')[1]!;
    rpcs.push({ fn, payload: JSON.parse(JSON.parse(String(init.body)).p_payload) });
    return Response.json(answers[fn] ?? {});
  });
});
afterEach(() => { vi.unstubAllGlobals(); });
const call = (path: string, body?: unknown) => handleApp(new Request(`https://w.test${path}`, body === undefined ? { headers: { authorization: `Bearer ${CREDENTIAL}` } }
  : { method: 'POST', headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), env(), auth) as Promise<Response>;

const reading = { sample_id: 'rhr-2019-01-02', revision: 1_700_000_000, signal: 'resting_heart_rate', unit: 'beats_per_minute', value: 55, start_at: '2019-01-02T05:00:00Z', end_at: '2019-01-02T06:00:00Z', day: '2019-01-02', utc_offset_minutes: 0 };
const chunk = { request_id: 'hist-chunk-0001', source: 'apple', consent_epoch: 1, timezone: 'UTC', kind: 'resting_heart_rate', cursor: '2019-01', samples: [reading, { signal: 'resting_heart_rate', value: 'bad' }] };
const receipt = { request_id: 'hist-chunk-0001', source: 'apple', consent_epoch: 1, accepted: 1, deleted: 0, ignored: 0, cursor: '2019-01', replayed: false, rejected: [{ change: 'sample', index: 1, signal: 'resting_heart_rate', reason: 'invalid_sample' }] };

describe('onboarding health history upload', () => {
  it('a chunk is a history-mode ingest with no anchor, each reading checked alone; only a kind\'s last chunk writes a fact, with its total', async () => {
    answers = { health_ingest: receipt, health_history_progress: { horizon: null, long_history: true, kinds: [{ source: 'apple', kind: 'resting_heart_rate', cursor: '2019-01', chunks: 40, samples: 5000 }] } };
    expect((await call('/app/v1/health/history/chunk', chunk)).status).toBe(200);
    expect(facts).toEqual([]);
    const res = await call('/app/v1/health/history/chunk', { ...chunk, last: true });
    expect([res.status, await res.json()]).toEqual([200, receipt]);
    expect(rpcs[0]!.fn).toBe('health_ingest');
    expect(rpcs[0]!.payload).toMatchObject({ history: { kind: 'resting_heart_rate', cursor: '2019-01' }, deletions: [], rejection: 'per_sample' });
    expect(rpcs[0]!.payload).not.toHaveProperty('anchor_after');
    expect(rpcs[1]!.payload).not.toHaveProperty('last');
    expect((rpcs[0]!.payload.samples as unknown[])[1]).toEqual({ rejected: 'invalid_sample', signal: 'resting_heart_rate' });
    expect(facts).toEqual([{ dedupe_key: 'onboarding:health:history:apple:resting_heart_rate', occurred_at: expect.any(Number), body: { kind: 'onboarding', source: 'health', event: 'chunk', signal: 'resting_heart_rate', count: 5000 } }]);
    // No reading rides in the fact: its words carry no value, whatever the arrival time's digits.
    expect(JSON.stringify(facts.map(({ occurred_at: _at, ...words }) => words))).not.toContain('55');
  });

  it('a replayed last chunk rewrites the same kind fact only (deduped), and a provider source is refused before the database', async () => {
    answers = { health_ingest: { ...receipt, replayed: true } };
    expect((await call('/app/v1/health/history/chunk', { ...chunk, last: true })).status).toBe(200);
    expect((await call('/app/v1/health/history/chunk', { ...chunk, source: 'whoop' })).status).toBe(400);
    expect(rpcs.map(rpc => rpc.fn)).toEqual(['health_ingest', 'health_history_progress']);
  });

  it('progress reads back per kind, and finishing writes the done fact with the total, or skipped when declined or empty', async () => {
    answers = { health_history_progress: { horizon: null, long_history: true, kinds: [{ source: 'apple', kind: 'resting_heart_rate', cursor: '2018-06', chunks: 2, samples: 300 }, { source: 'apple', kind: 'steps_window', cursor: '2020-01', chunks: 1, samples: 20 }] } };
    expect(await (await call('/app/v1/health/history')).json()).toEqual(answers.health_history_progress);
    const done = await call('/app/v1/health/history/finish', { request_id: 'hist-finish-01', outcome: 'done' });
    expect([done.status, await done.json()]).toEqual([200, { outcome: 'done', samples: 320 }]);
    // The first finish is kept: a later one is a duplicate in the owner's inbox.
    await call('/app/v1/health/history/finish', { request_id: 'hist-finish-02', outcome: 'no_data' });
    expect(facts.map(fact => fact.body)).toEqual([{ kind: 'onboarding', source: 'health', event: 'finished', outcome: 'done', count: 320 }]);
    expect(facts[0]!.dedupe_key).toBe('onboarding:health:finished:history');
  });
});

describe('long-history consent route', () => {
  it('grants and withdraws through the signed change with its epoch, and refuses a body outside the contract before the database', async () => {
    answers = { health_long_history_change: { long_history: 'granted', epoch: 1, replayed: false } };
    const granted = await call('/app/v1/health/long-history', { request_id: 'long-grant-0001', action: 'grant', version: 1, expected_epoch: 0 });
    expect([granted.status, await granted.json()]).toEqual([200, { long_history: 'granted', epoch: 1, replayed: false }]);
    expect(rpcs[0]).toEqual({ fn: 'health_long_history_change', payload: { request_id: 'long-grant-0001', action: 'grant', version: 1, expected_epoch: 0 } });
    answers = { health_long_history_change: { error: 'epoch_conflict' } };
    expect((await call('/app/v1/health/long-history', { request_id: 'long-grant-0002', action: 'withdraw', version: 1, expected_epoch: 0 })).status).toBe(409);
    expect((await call('/app/v1/health/long-history', { request_id: 'long-grant-0003', action: 'pause', version: 1, expected_epoch: 1 })).status).toBe(400);
    expect(rpcs).toHaveLength(2);
  });
});
