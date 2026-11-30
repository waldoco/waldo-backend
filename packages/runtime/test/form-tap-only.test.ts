import { describe, expect, it } from 'vitest';
import { appFormViewV1Schema } from '../../contracts/src/app/screens';
import { feelBook } from '../src/health/feel';
import { produceHealthScores, type ProducerDeps } from '../src/health/producer';
import { dailyScoresFor } from '../src/health/scores';
import { formRoute } from '../src/output/form-route';
import { screenRoute } from '../src/output/screen-routes';

// Form from the feel tap alone (owner ruling of 30 November; FORM_SPEC 7.3): an owner with no wearable who taps how they feel
// gets a Form labelled "from what you told me", on the app source's basis, never accepted, and never readiness invented
// without a tap. Synthetic owners and taps only.
const NOW = Date.parse('2026-11-30T09:30:00Z');
const READ_AT = '2026-11-30T09:30:00.000Z';
const seriesWith = (sources: readonly Readonly<{ source: string; consent_epoch: number }>[]) => ({ access: 'granted', read_at: READ_AT, sources: sources.map(s => ({ ...s, truncated: false, samples: [] })) });
const produce = async (over: Partial<ProducerDeps> & { sources?: readonly Readonly<{ source: string; consent_epoch: number }>[] }) => {
  const written: Record<string, unknown>[] = [];
  const { sources = [{ source: 'app', consent_epoch: 3 }], ...deps } = over;
  const outcome = await produceHealthScores({
    readSeries: async () => seriesWith(sources),
    writeContext: async payload => { written.push(JSON.parse(payload) as Record<string, unknown>); return { written: true }; },
    compute: dailyScoresFor('1', '1'),
    readFeel: async () => 2,
    ...deps,
  }, { now: NOW, timezone: 'UTC' });
  return { outcome, written };
};

describe('the producer: Form from the tap alone', () => {
  it('writes today\'s row on the app basis, Form a candidate from what the owner said, the rest unavailable', async () => {
    const { outcome, written } = await produce({});
    expect(outcome).toBe('written');
    expect(written).toHaveLength(1);
    const row = written[0]!;
    expect([row['day'], row['basis']]).toEqual(['2026-11-30', [{ source: 'app', consent_epoch: 3 }]]);
    const form = row['form'] as Record<string, unknown>;
    expect([form['algorithm_version'], form['activation'], typeof form['score']]).toEqual(['form.v11', 'candidate_unaccepted', 'number']);
    // Only what the owner said names no signal, so it carries no provenance or baseline.
    expect([form['used'], form['baseline']]).toEqual([undefined, undefined]);
    expect(row['recovery']).toHaveProperty('reason');
    expect(row['weight']).toHaveProperty('reason');
  });

  it('writes nothing without a tap, without the app source\'s consent, or without form.v11', async () => {
    for (const over of [{ readFeel: async () => null }, { sources: [{ source: 'apple', consent_epoch: 1 }] }, { compute: dailyScoresFor('1', undefined) }, { compute: dailyScoresFor(undefined, '1') }] as const) {
      const { outcome, written } = await produce(over);
      expect([outcome, written], JSON.stringify(Object.keys(over))).toEqual(['no_readings', []]);
    }
  });
});

describe('the Form screen: the tap alone instead of a 404', () => {
  const route = (feel: number | null, stored?: unknown) => formRoute({
    readSeries: async () => seriesWith([{ source: 'app', consent_epoch: 3 }]), busy: async () => null, timezone: 'UTC', now: NOW,
    feel: feelBook(async operation => (operation === 'feel_read' ? { value: feel } : null)),
    ...(stored === undefined ? {} : { readScores: async () => stored }),
  });
  it('serves Form from what the owner told it, low confidence, and still says there is nothing without a tap', async () => {
    const served = await route(2);
    expect(served.status).toBe(200);
    const view = appFormViewV1Schema.parse(await served.json());
    expect([view.basis, view.confidence, typeof view.form, view.recovery]).toEqual(['from_what_you_told_me', 'low', 'number', null]);
    expect((await route(null)).status).toBe(404);
  });
  it('shows the stored row\'s Form when the producer wrote one, with the reason it is only what the owner said', async () => {
    const stored = { scores: { day: '2026-11-30', form: { score: 31, algorithm_version: 'form.v11', activation: 'candidate_unaccepted', confidence: 0.18, used: { signals: [], days: [] } } } };
    const view = appFormViewV1Schema.parse(await (await route(2, stored)).json());
    expect([view.form, view.confidence]).toEqual([31, 'low']);
    expect(view.confidence_reasons).toContain('only_what_you_told_me');
  });
});

describe('a stored tap asks for the recompute that writes the row', () => {
  const memoryKv = () => { const map = new Map<string, unknown>(); return { get: <T,>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); }, delete: (key: string) => map.delete(key) }; };
  const post = (answer: number, tapped: () => Promise<void>) => screenRoute({ kv: memoryKv(), now: () => NOW,
    form: () => ({ timezone: 'UTC', readSeries: async () => null, busy: async () => null, feel: feelBook(async () => answer), tapped }) } as never,
    new Request('https://waldo.invalid/app/v1/form/feel', { method: 'POST', body: JSON.stringify({ request_id: 'r1', value: 2 }) }), '/app/v1/form/feel');
  it('asks once after a stored tap, never after a refused one, and a failed ask still answers stored', async () => {
    let asks = 0;
    expect(await (await post(9, async () => { asks += 1; }))!.json()).toEqual({ stored: true, reason: null });
    await post(0, async () => { asks += 1; });
    expect(asks).toBe(1);
    expect(await (await post(9, async () => { throw new Error('owner object busy'); }))!.json()).toEqual({ stored: true, reason: null });
  });
});
