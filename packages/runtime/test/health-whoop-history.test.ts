import { describe, expect, it } from 'vitest';
import { inboxFactInputSchema } from '../../contracts/src/inbox/facts';
import { whoopLandedFact } from '../src/health/providers/whoop-owner';
import { addNight, bodyRecord, connected, cycleRecord, DAY, newPlane, newWorld, NOW } from './helpers/whoop-fakes';

// The walk through an owner's WHOOP history: as far back as the history horizon allows, in passes WHOOP's shared limits
// leave room for, resumed where a pass stopped, restarted for a new grant. Every record is synthetic.
const nights = (plane: { samples: Map<string, { payload: Record<string, unknown> }> }) =>
  [...plane.samples.values()].filter(s => s.payload.signal === 'sleep_duration').map(s => s.payload.day as string).sort();
const listings = (calls: string[]) => calls.filter(call => /^GET \/(activity\/sleep|recovery|activity\/workout|cycle)$/.test(call)).length;

describe('WHOOP history walk', () => {
  it('reaches years back under the long-history grant, jumping each empty stretch with one request, and ends where WHOOP has nothing older', async () => {
    const h = await connected();
    for (const i of [0, 1, 2, 400, 401, 1100]) addNight(h.world, i);
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toHaveLength(6);
    expect(nights(h.plane)[0]).toBe('2023-10-17');
    expect(h.kv.get('whoop:history')).toMatchObject({ done: true, oldest_day: '2023-10-17' });
    // Three months with records and three empty ones, each empty one followed by one sleep and one cycle request: 30 listings,
    // where walking every month of the three years would take about 150.
    expect(listings(h.world.calls)).toBe(30);
    expect(h.armed.at(-1)).toBe(NOW + DAY);
  });

  it('stops a pass when WHOOP says few requests are left, resumes a minute later from the window it reached, and never fetches a window twice', async () => {
    const h = await connected();
    for (const i of [0, 40, 80, 120]) addNight(h.world, i);
    h.world.remaining = 10;
    h.world.reset = 42;
    expect(await h.owner.sync()).toBe('synced');
    expect(h.logs.map(line => line.code)).toContain('backfill_paused');
    // Not sooner than WHOOP's own reset, and not sooner than the resume interval.
    expect(h.armed.at(-1)).toBe(NOW + 65_000);
    const first = h.kv.get('whoop:history') as { next_to: number; done: boolean };
    expect(first).toMatchObject({ done: false, next_to: NOW - 30 * DAY });
    expect(nights(h.plane)).toHaveLength(1);
    h.world.remaining = null;
    h.clock.now = NOW + 65_000;
    const before = h.edgeCalls.length;
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toHaveLength(4);
    expect(h.kv.get('whoop:history')).toMatchObject({ done: true });
    const ends = h.edgeCalls.slice(before).filter(call => call.op === 'fetch' && call.path === 'activity/sleep').map(call => (call.query as Record<string, string>).end);
    expect(ends).not.toContain(new Date(NOW).toISOString());
  });

  it('waits for WHOOP\'s reset when it is longer than the resume interval', async () => {
    const h = await connected({}, 1);
    h.world.remaining = 5;
    h.world.reset = 300;
    expect(await h.owner.sync()).toBe('synced');
    expect(h.armed.at(-1)).toBe(NOW + 301_000);
  });

  it('keeps each pass to its own request budget when WHOOP sends no rate headers, and finishes across passes', async () => {
    const h = await connected();
    for (let i = 0; i < 40; i += 1) addNight(h.world, i * 30 + 5);
    let passes = 0, most = 0;
    while (!(h.kv.get('whoop:history') as { done?: boolean } | undefined)?.done && passes < 20) {
      const before = h.world.calls.length;
      expect(await h.owner.sync()).toBe('synced');
      most = Math.max(most, h.world.calls.length - before);
      passes += 1;
      h.clock.now += 65_000;
    }
    expect(passes).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(70);
    expect(nights(h.plane)).toHaveLength(40);
  });

  it('walks WHOOP\'s whole history under a copy-6 grant without the long-history grant', async () => {
    const plane = newPlane();
    plane.longHistory = false;
    const h = await connected({ plane });
    for (const i of [1, 60, 100, 300]) addNight(h.world, i);
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toHaveLength(4);
  });

  it('stops at the 90-day horizon under copy 4 without the long-history grant, and walks on from there once the owner grants it', async () => {
    const plane = newPlane();
    plane.copy = 4;
    plane.longHistory = false;
    const h = await connected({ plane });
    for (const i of [1, 60, 100, 300]) addNight(h.world, i);
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toEqual(['2026-08-22', '2026-10-20']);
    expect(h.kv.get('whoop:history')).toMatchObject({ done: true });
    h.plane.longHistory = true;
    h.clock.now = NOW + DAY;
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toHaveLength(4);
  });

  it('reads the horizon as the raw retention under copy 4 when the health plane cannot say it', async () => {
    const plane = newPlane();
    plane.copy = 4;
    plane.longHistory = null;
    const h = await connected({ plane });
    for (const i of [1, 100]) addNight(h.world, i);
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toEqual(['2026-10-20']);
    expect(h.logs.map(line => line.code)).toContain('horizon_unread');
  });

  it('walks again for a connection that finished the month-long backfill before the walk existed', async () => {
    const h = await connected();
    for (const i of [1, 200]) addNight(h.world, i);
    h.kv.set('whoop:cursor', { backfilled: true, next_from: null, last_sync_at: NOW - DAY });
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toHaveLength(2);
  });

  it('starts over for a new storage grant: a withdrawal purged the readings and the new grant has a new epoch', async () => {
    const h = await connected();
    for (const i of [1, 200]) addNight(h.world, i);
    await h.owner.sync();
    expect(nights(h.plane)).toHaveLength(2);
    // As the database's withdrawal: WHOOP's rows and their requests go, and the grant after it moves the epoch.
    h.plane.samples.clear(); h.plane.requests.clear(); h.plane.epoch = 2;
    h.clock.now = NOW + DAY;
    expect(await h.owner.sync()).toBe('synced');
    expect(nights(h.plane)).toHaveLength(2);
    expect(h.kv.get('whoop:history')).toMatchObject({ epoch: 2, done: true });
  });

  it('starts over when the grant moves to copy 6, so WHOOP\'s own scores arrive for the whole history', async () => {
    const plane = newPlane();
    plane.copy = 4;
    const world = newWorld();
    world.cycles.push(cycleRecord({ id: 800200, start: '2026-04-10T22:00:00.000Z', end: '2026-04-11T22:00:00.000Z', updated_at: '2026-04-11T22:05:00.000Z' }));
    const h = await connected({ plane, world });
    addNight(h.world, 194);
    await h.owner.sync();
    const scores = () => [...h.plane.samples.values()].filter(s => String(s.payload.signal).startsWith('provider_')).length;
    expect(scores()).toBe(0);
    h.plane.copy = 6;
    h.clock.now = NOW + DAY;
    expect(await h.owner.sync()).toBe('synced');
    expect(scores()).toBeGreaterThan(0);
    expect(h.kv.get('whoop:history')).toMatchObject({ scores: true, done: true });
  });

  it('says which kinds landed for the last days on each pass with something new, once for the history when the walk ends, and never a value', async () => {
    const h = await connected();
    for (const i of [0, 300]) addNight(h.world, i);
    await h.owner.sync();
    expect(h.landed.map(([day]) => day)).toEqual(['2026-10-21', '2025-12-25']);
    for (const [, kinds] of h.landed) expect(kinds).toContain('sleep_duration');
    h.clock.now = NOW + DAY;
    await h.owner.sync();
    expect(h.landed).toHaveLength(2);
    addNight(h.world, -1);
    h.clock.now = NOW + 2 * DAY;
    await h.owner.sync();
    expect(h.landed.at(-1)![0]).toBe('2026-10-22');
    expect(JSON.stringify(h.landed)).not.toMatch(/\d\.\d|"\d+"/);
  });

  it('says only the kinds that changed: an open cycle WHOOP rescored, not the unchanged nights and body beside it', async () => {
    const h = await connected();
    addNight(h.world, 0);
    h.world.body = bodyRecord();
    const open = (updated: string, strain: number) => cycleRecord({ id: 810050, start: '2026-10-20T22:10:00.000Z', end: null, updated_at: updated, score: { strain, kilojoule: 4_000, average_heart_rate: 66, max_heart_rate: 140 } });
    h.world.cycles.push(open('2026-10-21T07:30:00.000Z', 4.2));
    await h.owner.sync();
    const first = h.landed.length;
    expect(h.landed[0]![1]).toEqual(expect.arrayContaining(['sleep_duration', 'body_mass', 'provider_day_strain']));
    h.world.cycles[0] = open('2026-10-21T09:30:00.000Z', 6.8);
    h.clock.now = NOW + 2 * 3_600_000;
    await h.owner.sync();
    expect(h.landed).toHaveLength(first + 1);
    expect(h.landed.at(-1)![1]).toEqual(['provider_day_strain']);
    // The body WHOOP holds keeps the day it was first read on, not each later read's.
    expect([...h.plane.samples.values()].filter(s => s.payload.signal === 'body_mass').map(s => s.payload.day)).toEqual(['2026-10-21']);
  });

  it('says it once a pass even when arming the next pass fails after the readings landed', async () => {
    const h = await connected();
    addNight(h.world, 0);
    h.armed.push = () => { throw new Error('scheduler unavailable'); };
    await expect(h.owner.sync()).rejects.toThrow('scheduler unavailable');
    // The last days, and the finished walk: two, not four.
    expect(h.landed).toHaveLength(2);
  });

  it('logs WHOOP\'s Cache-Control as one bounded word a pass, never the header itself', async () => {
    const h = await connected({}, 1);
    h.world.cacheControl = 'private, max-age=0, no-cache';
    await h.owner.sync();
    expect(h.logs.filter(line => line.code.startsWith('cache_'))).toEqual([{ hop: 'whoop', ok: true, code: 'cache_no_cache' }]);
    expect(JSON.stringify(h.logs)).not.toContain('max-age');
  });

  it('builds the inbox fact the fact schema takes: kind names only, spo2 left off, and none when no name is left', () => {
    const fact = whoopLandedFact('2026-10-21', ['sleep_duration', 'spo2', 'provider_recovery'], NOW);
    expect(inboxFactInputSchema.safeParse(fact).success).toBe(true);
    expect(fact?.body).toEqual({ kind: 'health_landed', source: 'whoop', day: '2026-10-21', signals: ['sleep_duration', 'provider_recovery'] });
    expect(whoopLandedFact('2026-10-21', ['spo2'], NOW)).toBeNull();
    // The schema itself refuses a name with a digit, which is why it is left off.
    expect(inboxFactInputSchema.safeParse({ ...fact, body: { ...fact!.body, signals: ['spo2'] } }).success).toBe(false);
  });
});
