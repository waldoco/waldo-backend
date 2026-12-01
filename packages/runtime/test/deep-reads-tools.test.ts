import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { deepReadHandlers, requestPhoneSyncHandler } from '../src/tools/live/deep-reads';

const clock = { timezone: 'Asia/Kolkata', now: () => new Date('2026-11-29T06:00:00Z') };
const health = { consent: async () => ({ kind: 'not_linked' }) } as never;

describe('deep read tools', () => {
  it('descriptions stay short and every tool reads the inbox it is given', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName('deep-reads'));
    await runInDurableObject(stub, async (_i, state) => {
      const tools = deepReadHandlers(() => inboxStore(state.storage.sql), clock, health);
      expect(tools.map(t => t.name)).toEqual(['whats_new_since', 'person_view', 'device_day', 'get_health_baselines', 'query_health']);
      for (const tool of tools) expect(tool.description.length).toBeLessThan(400);
      const [whatsNew, , device] = tools as never as Array<{ handle(a: unknown, c: unknown): Promise<{ ok: boolean; data?: unknown; source_taint?: unknown; code?: string }> }>;
      const page = await whatsNew!.handle({ cursor: 0, limit: 50 }, {});
      expect(page).toMatchObject({ ok: true, data: { facts: [], next: null }, source_taint: 'external' });
      expect(await device!.handle({ day: '2026-12-05' }, {})).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await device!.handle({ day: '2026-11-29' }, {})).toMatchObject({ ok: true, data: { day: '2026-11-29', places: [] } });
    });
  });
  it('whats_new_since tells the run how far it read, and only for a read of every kind', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName('deep-reads-frontier'));
    await runInDurableObject(stub, async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      for (let i = 1; i <= 5; i += 1) inbox.append({ dedupe_key: `loc:${i}`, occurred_at: Date.parse('2026-11-29T04:00:00Z') + i, body: { kind: 'location', place: `Place ${i}`, change: 'arrived' } });
      const [whatsNew] = deepReadHandlers(() => inbox, clock, health) as never as Array<{ handle(a: unknown, c: unknown): Promise<{ ok: boolean; data?: Record<string, unknown> }> }>;
      const read: [number, number][] = [];
      const ctx = { runScope: { readFacts: (from: number, through: number) => { read.push([from, through]); } } };
      const page = await whatsNew!.handle({ cursor: 2, limit: 2 }, ctx);
      expect(page.data).toMatchObject({ next: 4 });
      expect(page.data).not.toHaveProperty('through');
      await whatsNew!.handle({ cursor: 4, limit: 50 }, ctx);
      expect(read).toEqual([[2, 4], [4, 5]]);
      await whatsNew!.handle({ cursor: 0, limit: 50, kinds: ['mail'] }, ctx);
      expect(read).toHaveLength(2);
    });
  });
  it('query_health asks the health plane for aggregates or daily rows and says when consent is missing', async () => {
    const asked: unknown[] = [];
    const answer = { access: 'granted', metric: 'steps_window', grain: 'week', from: '2026-11-02', to: '2026-11-15', buckets: [{ key: '2026-11-02', n: 7, mean: 1 }] };
    const book = { consent: async () => ({ kind: 'granted', sources: new Set(['apple']) }), series: async () => null,
      aggregate: async (q: unknown) => { asked.push(q); return answer; }, daily: async (r: unknown) => { asked.push(r); return { access: 'granted', days: [] }; } };
    const query = deepReadHandlers(() => null as never, clock, book as never).find(t => t.name === 'query_health') as never as { turn_only_output?: true; handle(a: unknown, c: unknown): Promise<unknown> };
    expect(query.turn_only_output).toBe(true);
    const aggregate = { view: 'aggregate', metric: 'overnight_hrv', method: 'rmssd', from: '2026-11-02', to: '2026-11-15', grain: 'week', stats: ['mean'], compare_metric: 'steps_window', lag_days: -1 };
    expect(await query.handle(aggregate, {})).toEqual({ ok: true, data: answer, source_taint: null });
    expect(await query.handle({ view: 'daily', from: '2026-11-01', to: '2026-11-29', signals: ['spo2'] }, {})).toMatchObject({ ok: true, data: { days: [] } });
    expect(asked).toEqual([
      { metric: 'overnight_hrv', method: 'rmssd', from: '2026-11-02', to: '2026-11-15', grain: 'week', stats: ['mean'], compare: { metric: 'steps_window', lag_days: -1 } },
      { from: '2026-11-01', to: '2026-11-29', signals: ['spo2'] }]);
    const refusing = deepReadHandlers(() => null as never, clock, { ...book, aggregate: async () => ({ error: 'invalid_request' }) } as never).find(t => t.name === 'query_health') as never as typeof query;
    expect(await refusing.handle(aggregate, {})).toMatchObject({ ok: false, code: 'invalid_args' });
    const unlinked = deepReadHandlers(() => null as never, clock, health).find(t => t.name === 'query_health') as never as typeof query;
    expect(await unlinked.handle(aggregate, {})).toEqual({ ok: true, data: { state: 'unavailable', reason: 'not_linked' }, source_taint: null });
  });
  it('request_phone_sync passes the topics to the port and answers its route', async () => {
    const asked: string[][] = [];
    const tool = requestPhoneSyncHandler({ async request(topics) { asked.push([...topics]); return 'coalesced'; } });
    expect(tool.description.length).toBeLessThan(400);
    expect(await tool.handle({ topics: ['health'], reason: 'stale sleep' }, {} as never)).toEqual({ ok: true, data: { route: 'coalesced' }, source_taint: null });
    expect(asked).toEqual([['health']]);
  });
});
