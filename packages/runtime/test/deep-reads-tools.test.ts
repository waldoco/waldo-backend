import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { deepReadHandlers, requestPhoneSyncHandler } from '../src/tools/live/deep-reads';
import { buildSessionState } from '@waldo/contracts';
import { sanitise } from '../src/scribe/sanitiser';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';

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
  // The Form curve, live from the health plane: what was measured so far today and what is projected for the rest of it,
  // each point labelled. Consent is checked on every call; a day with no curve says so and never shows a made-up line.
  it('query_health form reads the day\'s measured and projected Form curve live, and says so when there is none', async () => {
    const day = '2026-11-29', now = new Date('2026-11-29T06:00:00Z');
    const form = { score: 64, zone: 'good', algorithm_version: 'form.v9', activation: 'accepted', confidence: 0.7 };
    const curve = { version: 'form-curve.v1', points: [
      { at: '2026-11-29T04:00:00.000Z', score: 58, kind: 'measured' }, { at: '2026-11-29T05:45:00.000Z', score: 64, kind: 'measured' },
      { at: '2026-11-29T08:30:00.000Z', score: 72, kind: 'projected' }, { at: '2026-11-29T12:30:00.000Z', score: 55, kind: 'projected' }] };
    const asked: string[] = [];
    const book = (row: unknown, consent: unknown = { kind: 'granted', sources: new Set(['apple']) }) => ({
      consent: async () => consent, series: async () => null, scores: async (d: string) => { asked.push(d); return row; } });
    const formRead = (b: ReturnType<typeof book>) => deepReadHandlers(() => null as never, { timezone: 'Asia/Kolkata', now: () => now }, b as never).find(t => t.name === 'query_health') as never as { handle(a: unknown, c: unknown): Promise<{ ok: boolean; code?: string; data?: unknown; source_taint?: unknown }> };
    const shown = await formRead(book({ scores: { day, timezone: 'Asia/Kolkata', compiled_at: '2026-11-29T05:50:00Z', form, form_curve: curve } })).handle({ view: 'form', from: day, to: day }, {});
    expect(shown).toMatchObject({ ok: true, source_taint: null, data: { state: 'available', day, algorithm_version: 'form-curve.v1', points: curve.points } });
    expect(asked).toEqual([day]);
    const bare = await formRead(book({ scores: { day, timezone: 'Asia/Kolkata', compiled_at: '2026-11-29T05:50:00Z', form } })).handle({ view: 'form', from: day, to: day }, {});
    expect(bare).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'intraday_inputs_unavailable' } });
    asked.length = 0;
    const refused = await formRead(book({}, { kind: 'consent_withdrawn' })).handle({ view: 'form', from: day, to: day }, {});
    expect(refused).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' } });
    expect(asked).toEqual([]);
    expect(await formRead(book({})).handle({ view: 'form', from: '2026-11-30', to: '2026-11-30' }, {})).toMatchObject({ ok: false, code: 'invalid_args' });
  });

  it('the Form curve the model read is gone on the next read once the owner withdraws model use', async () => {
    const day = '2026-11-29', now = new Date('2026-11-29T06:00:00Z');
    const row = { scores: { day, timezone: 'Asia/Kolkata', compiled_at: '2026-11-29T05:50:00Z', form: { score: 64, zone: 'good', algorithm_version: 'form.v9', activation: 'accepted', confidence: 0.7 },
      form_curve: { version: 'form-curve.v1', points: [{ at: '2026-11-29T05:45:00.000Z', score: 64, kind: 'measured' }, { at: '2026-11-29T08:30:00.000Z', score: 72, kind: 'projected' }] } } };
    let consent: unknown = { kind: 'granted', sources: new Set(['apple']) };
    const book = { consent: async () => consent, series: async () => null, scores: async () => row };
    const read = deepReadHandlers(() => null as never, { timezone: 'Asia/Kolkata', now: () => now }, book as never).find(t => t.name === 'query_health') as never as { handle(a: unknown, c: unknown): Promise<unknown> };
    expect(await read.handle({ view: 'form', from: day, to: day }, {})).toMatchObject({ ok: true, data: { state: 'available' } });
    consent = { kind: 'consent_withdrawn' };
    const after = await read.handle({ view: 'form', from: day, to: day }, {});
    expect(after).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' } });
    expect(JSON.stringify(after)).not.toContain('"score"');
  });

  // The owner asks "when will I have energy for the hard work today?": their turn reads the curve through the real dispatcher
  // (schema, allowlist, turn-only result), and the model gets the projected points to answer from.
  it('an owner turn reads today\'s Form curve through the dispatcher to answer when they will have energy', async () => {
    const day = '2026-11-29', now = new Date('2026-11-29T06:00:00Z');
    const row = { scores: { day, timezone: 'Asia/Kolkata', compiled_at: '2026-11-29T05:50:00Z', form: { score: 64, zone: 'good', algorithm_version: 'form.v9', activation: 'accepted', confidence: 0.7 },
      form_curve: { version: 'form-curve.v1', points: [{ at: '2026-11-29T05:45:00.000Z', score: 64, kind: 'measured' }, { at: '2026-11-29T08:30:00.000Z', score: 72, kind: 'projected' }] } } };
    const book = { consent: async () => ({ kind: 'granted', sources: new Set(['apple']) }), series: async () => null, scores: async () => row };
    const handler = deepReadHandlers(() => null as never, { timezone: 'Asia/Kolkata', now: () => now }, book as never).find(t => t.name === 'query_health')!;
    const ctx = { authenticatedUserId: 'user-1', trigger: 'user_message', hasApproval: () => true, sourceTaint: null, toolArgSourceTaint: null, sanitise,
      session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1_700_000_000_000 }) } as ToolDispatcherContext;
    const result = await dispatchTool({ id: 'c1', name: 'query_health', args: { view: 'form', from: day, to: day } }, ctx, { handlers: [handler as never] });
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).toContain('"kind":"projected"');
    expect(JSON.stringify(result)).toContain('2026-11-29T08:30:00.000Z');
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
  it('request_phone_sync passes the topics to the port and says how the ask went, best effort, with the id an answer will name', async () => {
    const asked: string[][] = [];
    const routes = ['socket', 'push', 'coalesced', 'none', 'rate_limited'] as const;
    let next = 0;
    const tool = requestPhoneSyncHandler({ async request(topics) { asked.push([...topics]); const route = routes[next++]!; return { route, request_id: route === 'none' || route === 'rate_limited' ? null : `sync-${next}` }; } });
    expect(tool.description.length).toBeLessThan(600);
    const results = [];
    for (const _ of routes) results.push(await tool.handle({ topics: ['phone_calendar', 'contacts'], reason: 'the owner asked who is coming tonight' }, {} as never));
    expect(asked).toEqual(routes.map(() => ['phone_calendar', 'contacts']));
    expect(results.map(result => (result as { data: Record<string, unknown> }).data)).toEqual([
      { request_id: 'sync-1', route: 'socket', sent: true, delivery: 'best_effort', how: expect.any(String) },
      { request_id: 'sync-2', route: 'push', sent: true, delivery: 'best_effort', how: expect.any(String) },
      { request_id: 'sync-3', route: 'coalesced', sent: true, delivery: 'best_effort', how: expect.any(String) },
      { request_id: null, route: 'none', sent: false, delivery: 'best_effort', how: expect.any(String) },
      { request_id: null, route: 'rate_limited', sent: false, delivery: 'best_effort', how: expect.any(String) },
    ]);
    for (const result of results) expect(result).toMatchObject({ ok: true, source_taint: null });
  });
});
