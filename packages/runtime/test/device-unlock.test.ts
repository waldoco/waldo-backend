import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { APP_DEVICE_UNLOCK_PATH } from '../../contracts/src/app/device-signals';
import { DEVICE_SIGNAL_PATHS, deviceSignals, deviceSignalsRequest } from '../src/channels/device-signals';
import { inboxStore } from '../src/inbox/store';
import { loopInboxPort } from '../src/inbox/loop-port';

// The owner picked up their phone (device revision 2): an unlock reaches the owner's runs as one device fact, with how long the
// phone sat locked when the phone knows it. Synthetic device and times.
const NOW = Date.parse('2026-12-01T01:30:00Z');
const DEVICE = '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b';
let n = 0;
const rid = () => `unlock-${(n += 1).toString().padStart(8, '0')}`;
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const inSignals = (work: (post: (body: unknown) => Promise<Response>, facts: () => readonly { occurred_at: number; body: Record<string, unknown> }[], summaries: () => readonly string[]) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`device-unlock-${n += 1}`)), async (_i, state) => {
    const sql = state.storage.sql, inbox = inboxStore(sql, () => NOW);
    const signals = deviceSignals(sql, { now: () => NOW, inbox: () => inbox, healthReadable: () => false });
    const post = (body: unknown) => deviceSignalsRequest(new Request(`https://telegram-owner${APP_DEVICE_UNLOCK_PATH}`, { method: 'POST', body: JSON.stringify(body) }), signals, w => state.storage.transactionSync(w));
    await work(post, () => inbox.listSince(0, 100).facts as never, () => loopInboxPort(inbox).since(null, 100).facts.map(fact => fact.summary));
  });

describe('the phone unlock signal', () => {
  it('golden: the first unlock after the night is one device fact the run reads with how long the phone was locked', async () => inSignals(async (post, facts, summaries) => {
    expect(DEVICE_SIGNAL_PATHS.has(APP_DEVICE_UNLOCK_PATH)).toBe(true);
    const first = await post({ request_id: rid(), device_id: DEVICE, observed_at: at(0), locked_minutes: 455 });
    expect([first.status, await first.json()]).toEqual([200, expect.objectContaining({ status: 'accepted', replayed: false })]);
    expect(facts().map(f => [f.body.kind, f.body.event, f.body.detail, f.occurred_at])).toEqual([['device', 'unlocked', 'after 455 minutes locked', NOW]]);
    expect(summaries()).toEqual(['Phone: unlocked (after 455 minutes locked)']);
  }));

  it('unlocks from one phone within thirty minutes are one fact; a later one is another', async () => inSignals(async (post, facts) => {
    const unlock = async (minutes: number) => (await (await post({ request_id: rid(), device_id: DEVICE, observed_at: at(minutes) })).json() as { status: string }).status;
    expect(await unlock(0)).toBe('accepted');
    expect(await unlock(12)).toBe('coalesced');
    expect(await unlock(29)).toBe('coalesced');
    expect(await unlock(31)).toBe('accepted');
    expect(facts().map(f => [f.body.event, f.body.detail ?? null])).toEqual([['unlocked', null], ['unlocked', null]]);
  }));

  it('refuses a malformed unlock and a replay with another body', async () => inSignals(async (post, facts) => {
    for (const bad of [{ request_id: rid(), device_id: DEVICE, observed_at: at(0), locked_minutes: -1 }, { request_id: rid(), device_id: 'phone', observed_at: at(0) },
      { request_id: rid(), device_id: DEVICE, observed_at: at(0), screen: 'home' }]) expect((await post(bad)).status).toBe(400);
    const body = { request_id: rid(), device_id: DEVICE, observed_at: at(0) };
    await post(body);
    expect((await post({ ...body, locked_minutes: 3 })).status).toBe(409);
    expect(facts()).toHaveLength(1);
  }));
});
