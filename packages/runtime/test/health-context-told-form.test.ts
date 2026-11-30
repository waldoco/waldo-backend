import { describe, expect, it } from 'vitest';
import { toContextHealthMaterial, type HealthContextRow } from '../src/channels/health-context';
import { renderHealth } from '../src/context-composer/prompt';
import { produceHealthScores } from '../src/health/producer';
import { dailyScoresFor } from '../src/health/scores';

// The model's health block for an owner whose only body data is today's feel tap (owner ruling of 30 November): Form is
// named, in words, as coming only from what the owner said, with its confidence; never a number and never a readiness the
// tap did not give. Synthetic owner and tap.
const NOW = Date.parse('2026-11-30T09:30:00Z');
const clock = { timezone: 'UTC', now: () => new Date(NOW) };

const toldRow = async (feel: 1 | 2 | 3 | 4 | 5): Promise<HealthContextRow> => {
  let written: Record<string, unknown> | null = null;
  await produceHealthScores({
    readSeries: async () => ({ access: 'granted', read_at: '2026-11-30T09:30:00.000Z', sources: [{ source: 'app', consent_epoch: 1, truncated: false, samples: [] }] }),
    writeContext: async payload => { written = JSON.parse(payload) as Record<string, unknown>; return { written: true }; },
    compute: dailyScoresFor('1', '1'), readFeel: async () => feel,
  }, { now: NOW, timezone: 'UTC' });
  if (!written) throw new Error('the producer wrote no row');
  const { timezone: _tz, read_at: _readAt, ...kept } = written as Record<string, unknown>;
  return { context: { ...kept, id: 'ctx-told', compiled_at: '2026-11-30T09:00:00.000Z' } as never, previous: null };
};

describe('Form from what the owner told Waldo, in the model\'s block', () => {
  it('names Form as the owner\'s own word, low confidence, with no number and no Recovery', async () => {
    const material = toContextHealthMaterial(await toldRow(2), clock, undefined, { partial: true });
    expect(material).not.toBeNull();
    const view = material!.view as Record<string, unknown>;
    expect(view['told_form']).toEqual({ form_zone: 'depleted', algorithm_version: 'form.v11', confidence_band: 'low' });
    const block = renderHealth(material);
    expect(block).toMatch(/Form: depleted, only from what the owner told Waldo today/);
    expect(block).toMatch(/no recovery reading/i);
    expect(block).not.toMatch(/\b25\b|\b0\.3\b/);
  });

  it('a better tap reads as a better word, and without the partial switch the block stays absent as before', async () => {
    const view = toContextHealthMaterial(await toldRow(5), clock, undefined, { partial: true })!.view as Record<string, unknown>;
    expect((view['told_form'] as { form_zone: string }).form_zone).not.toBe('depleted');
    expect(toContextHealthMaterial(await toldRow(2), clock)).toBeNull();
  });
});
