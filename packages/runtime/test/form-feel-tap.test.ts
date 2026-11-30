import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feelBook } from '../src/health/feel';
import { dailyScoresFor } from '../src/health/scores';
import { screenRoute } from '../src/output/screen-routes';
import { goldenProducerCases, producerPayloads } from './support/health-golden';

// The feel tap (owner ruling 17, C4): 1 to 5 on the health plane, an input to form.v11 on the row and on the Form screen, kept
// only under health storage consent, its value never in a log line. Synthetic owners and taps only.
const NOW = Date.parse('2026-11-30T09:30:00Z');
const memoryKv = () => { const map = new Map<string, unknown>(); return { get: <T,>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); }, delete: (key: string) => map.delete(key) }; };
const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  for (const level of ['log', 'error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the feel book', () => {
  it('stores under consent, says when consent is missing, and reads only a tap 1 to 5', async () => {
    const calls: [string, string][] = [];
    const book = (answer: unknown) => feelBook(async (operation, payload) => { calls.push([operation, payload]); return answer; });
    expect(await book(7).add({ value: 3, day: '2026-11-30', at: '2026-11-30T09:30:00.000Z' })).toBe('stored');
    expect(calls[0]).toEqual(['feel_add', '{"value":3,"day":"2026-11-30","at":"2026-11-30T09:30:00.000Z"}']);
    expect(await book(0).add({ value: 3, day: '2026-11-30', at: '2026-11-30T09:30:00.000Z' })).toBe('consent_required');
    for (const answer of [-1, null, 'x']) expect(await book(answer).add({ value: 3, day: '2026-11-30', at: '2026-11-30T09:30:00.000Z' })).toBe('unavailable');
    expect(await book({ value: 4 }).read('2026-11-30')).toBe(4);
    for (const answer of [{ value: null }, { value: 6 }, { error: 'consent_required' }, null]) expect(await book(answer).read('2026-11-30')).toBeNull();
  });
});

describe('POST /app/v1/form/feel', () => {
  const route = (feel: ReturnType<typeof feelBook> | undefined, body: unknown) => screenRoute({ kv: memoryKv(), now: () => NOW,
    form: () => ({ timezone: 'Asia/Kolkata', readSeries: async () => null, busy: async () => null, ...(feel ? { feel } : {}) }) } as never,
    new Request('https://waldo.invalid/app/v1/form/feel', { method: 'POST', body: JSON.stringify(body) }), '/app/v1/form/feel');
  it('keeps the tap on the owner\'s local day, and says plainly when health storage consent is off', async () => {
    const added: unknown[] = [];
    const stored = feelBook(async (operation, payload) => { added.push([operation, JSON.parse(payload)]); return 9; });
    expect(await (await route(stored, { request_id: 'r1', value: 2 }))!.json()).toEqual({ stored: true, reason: null });
    // 09:30Z is 15:00 in Kolkata on 30 Nov.
    expect(added).toEqual([['feel_add', { value: 2, day: '2026-11-30', at: '2026-11-30T09:30:00.000Z' }]]);
    expect(await (await route(feelBook(async () => 0), { request_id: 'r2', value: 2 }))!.json()).toEqual({ stored: false, reason: 'consent_required' });
    for (const bad of [{ request_id: 'r3', value: 0 }, { request_id: 'r3', value: 6 }, { request_id: 'r3', value: 2.5 }, { value: 3 }]) expect((await route(stored, bad))!.status).toBe(400);
    expect((await route(undefined, { request_id: 'r4', value: 3 }))!.status).toBe(503);
    expect(logged.join('\n')).not.toMatch(/"value"|feel_add/);
  });
});

describe('form.v11 takes the tap', () => {
  it('the row\'s Form reads today\'s tap, and only with the form.v11 switch', async () => {
    const spec = goldenProducerCases.apple_mature_with_calendar!;
    const lastForm = async (formV11: string | undefined, feel: 1 | 5 | null) => {
      const rows = (await producerPayloads(dailyScoresFor('1', formV11), spec, { readFeel: async () => feel })).map(payload => JSON.parse(payload) as { form: { score?: number; algorithm_version?: string } });
      return rows.at(-1)!.form;
    };
    const without = await lastForm('1', null), low = await lastForm('1', 1), high = await lastForm('1', 5);
    expect(without.algorithm_version).toBe('form.v11');
    expect(low.score!).toBeLessThan(without.score!);
    expect(high.score!).toBeGreaterThan(low.score!);
    expect((await lastForm(undefined, 1)).score).toBe((await lastForm(undefined, null)).score);
    expect(logged.join('\n')).not.toMatch(/feel/i);
  });
});
