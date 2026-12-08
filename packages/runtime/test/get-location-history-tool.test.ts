import { describe, expect, it } from 'vitest';
import { getLocationHistoryResultSchema, TOOL_PERMISSIONS, triggerTypeSchema } from '@waldo/contracts';
import { md5Hex } from '../src/channels/md5';
import { getLocationHistoryHandler, locationReadBook, LOCATION_PAGE } from '../src/tools/live/location';
import { toolsWhere } from '../src/tools/records';
import { runSources } from '../src/tasks/run-inventory';

// Synthetic values: made-up points around a made-up place. "now" is 12:00 UTC on 6 Dec 2026.
const clock = { timezone: 'Asia/Kolkata', now: () => new Date('2026-12-06T12:00:00Z') };
const point = (minute: number, extra: Record<string, unknown> = {}) => ({
  at: new Date(Date.parse('2026-12-06T00:00:00Z') + minute * 60_000).toISOString(), latitude: 19.0761, longitude: 72.8775, accuracy_m: 65, place: null, change: 'point', ...extra,
});

const fake = (answer: unknown) => {
  const calls: { fn: string; message: string; args: Record<string, string | number> }[] = [];
  const call = async (fn: string, message: string, args: Record<string, string | number>) => {
    calls.push({ fn, message, args });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, handler: getLocationHistoryHandler(locationReadBook(call, 'do-x'), clock) };
};
const ctx = { runOrigin: 'owner' } as never;

describe('get_location_history', () => {
  it('is the owner\'s own turn only, turn-only output, in the phone brain (withheld from traces)', () => {
    const { handler } = fake({ points: [] });
    expect(handler.turn_only_output).toBe(true);
    expect(handler.trigger_allowlist).toEqual(['user_message']);
    expect(triggerTypeSchema.options.filter(trigger => TOOL_PERMISSIONS[trigger].includes('get_location_history'))).toEqual(['user_message']);
    expect(toolsWhere(record => record.brain === 'phone')).toContain('get_location_history');
    expect(handler.description.length).toBeLessThan(600);
  });

  it('signs one location read from since over the exact payload, the last day by default', async () => {
    const { calls, handler } = fake({ points: [] });
    await handler.handle({}, ctx);
    await handler.handle({ since: '2026-12-01T00:00:00Z' }, ctx);
    const first = JSON.stringify({ source: 'location', since: '2026-12-05T12:00:00.000Z' });
    const second = JSON.stringify({ source: 'location', since: '2026-12-01T00:00:00.000Z' });
    expect(calls).toEqual([
      { fn: 'phone_context_read', message: `phone_context.read.do-x.${md5Hex(first)}`, args: { p_do_name: 'do-x', p_payload: first } },
      { fn: 'phone_context_read', message: `phone_context.read.do-x.${md5Hex(second)}`, args: { p_do_name: 'do-x', p_payload: second } },
    ]);
  });

  it('gives a page of points oldest first, with the instant to pass back as since for the rest', async () => {
    const points = Array.from({ length: LOCATION_PAGE + 5 }, (_, i) => point(i * 5, i === 0 ? { place: 'Testville', change: 'arrived' } : {}));
    const { handler } = fake({ points });
    const answer = await handler.handle({}, ctx) as { ok: true; data: { state: 'available'; points: unknown[]; next: string | null }; source_taint: null };
    expect(answer.data.points).toHaveLength(LOCATION_PAGE);
    expect(answer.data.points[0]).toEqual({ at: points[0]!.at, latitude: 19.0761, longitude: 72.8775, accuracy_m: 65, place: 'Testville', change: 'arrived' });
    expect(answer.data.points[1]).not.toHaveProperty('place');
    expect(answer.data.next).toBe(points[LOCATION_PAGE]!.at);
    expect(getLocationHistoryResultSchema.safeParse(answer.data).success).toBe(true);
    const last = await fake({ points: points.slice(0, 3) }).handler.handle({}, ctx) as typeof answer;
    expect(last.data.next).toBeNull();
  });

  it('says why there is nothing: no points, consent, not linked, a failed read, a row that does not parse', async () => {
    const reason = async (answer: unknown) => ((await fake(answer).handler.handle({}, ctx)) as { data: { reason?: string; points?: unknown[] } }).data;
    expect(await reason({ points: [] })).toEqual({ state: 'unavailable', reason: 'no_data' });
    expect(await reason({ error: 'consent_required' })).toEqual({ state: 'unavailable', reason: 'consent_required' });
    expect(await reason({ error: 'not_linked' })).toEqual({ state: 'unavailable', reason: 'not_linked' });
    expect(await reason({ error: 'invalid_request' })).toEqual({ state: 'unavailable', reason: 'read_failed' });
    expect(await reason(new Error('down'))).toEqual({ state: 'unavailable', reason: 'read_failed' });
    expect(await reason({ nope: true })).toEqual({ state: 'unavailable', reason: 'read_failed' });
    expect((await reason({ points: [point(0), { ...point(5), latitude: 'x' }] })).points).toHaveLength(1);
  });

  it('reads nothing in a run Waldo started, or one that is not the owner\'s own', async () => {
    for (const runOrigin of ['waldo', 'owner_standing', 'external', undefined]) {
      const { calls, handler } = fake({ points: [point(0)] });
      expect((await handler.handle({}, { runOrigin } as never) as { data: unknown }).data).toEqual({ state: 'unavailable', reason: 'owner_turn_only' });
      expect(calls).toEqual([]);
    }
  });

  it('is listed in what exists while it is offered', () => {
    const sources = runSources({ lookup: () => false, findings: () => 0, google: async () => false });
    expect(sources.some(source => source.tools.includes('get_location_history'))).toBe(true);
  });
});
