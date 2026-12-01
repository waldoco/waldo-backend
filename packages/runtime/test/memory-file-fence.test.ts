import { describe, expect, it } from 'vitest';
import { healthNumbersRefused, noteHealthRead, noteHealthValues } from '../src/memory/memory-file-fence';

// The health write fence on the memory files (ADR-0091, ruling of 30 November): a file may not carry a value a health-plane
// read returned in the same run. It is an exact-value fence, not a reading of the text: a single-digit count stays free ("3
// meetings"), a date stays free, and a dated number the owner stated in their own words is allowed even when a reading
// matches it. Synthetic values throughout.
const run = () => ({}) as { healthReadNumbers?: Set<string> };

describe('which values a run has read from the health plane', () => {
  it('keeps the numbers a health read returned, and only from health reads', () => {
    const ctx = run();
    noteHealthRead(ctx, 'get_health', { hrv: { value: 62.4, unit: 'ms' }, resting_hr: 51, sleep: [{ minutes: 431 }] });
    noteHealthRead(ctx, 'query_calendar', { events: [{ attendees: 47 }] });
    expect([...ctx.healthReadNumbers!].sort()).toEqual(['431', '51', '62', '62.4'].sort());
  });

  it('takes the health block the host put in the run\'s context the same way', () => {
    const ctx = run();
    noteHealthValues(ctx, { form: { score: 31, confidence: 0.3 }, day: '2026-11-30' });
    expect([...ctx.healthReadNumbers!].sort()).toEqual(['0', '0.3', '31'].sort());
  });

  it('never takes digits from strings, so a read time or a day is not a reading', () => {
    const ctx = run();
    noteHealthRead(ctx, 'query_health', { read_at: '2026-11-30T09:30:00.000Z', day: '2026-11-30', note: 'about 62' });
    expect(ctx.healthReadNumbers?.size ?? 0).toBe(0);
  });
});

describe('a memory file write against the run\'s health reads', () => {
  const read = () => { const ctx = run(); noteHealthRead(ctx, 'get_health', { hrv: 62.4, resting_hr: 51, steps: 8214, weight_kg: 74.5, meetings: 3 }); return ctx.healthReadNumbers!; };

  it('refuses a synced value, rounded or as returned', () => {
    expect(healthNumbersRefused('HRV was 62.4 this morning.', read(), [])).toEqual(['62.4']);
    expect(healthNumbersRefused('HRV around 62 lately.', read(), [])).toEqual(['62']);
    expect(healthNumbersRefused('Walked 8,214 steps.', read(), [])).toEqual(['8214']);
  });

  it('lets a single-digit count, a date and unrelated numbers through', () => {
    expect(healthNumbersRefused('3 meetings on Tuesday.', read(), [])).toEqual([]);
    expect(healthNumbersRefused('Review on 30 November 2026.', read(), [])).toEqual([]);
    expect(healthNumbersRefused('Lives at flat 12.', read(), [])).toEqual([]);
  });

  it('allows a dated number the owner stated, even when a reading matches it', () => {
    const stated = ['On 28 Nov the owner said they weighed 74.5 kg.'];
    expect(healthNumbersRefused('Weighed 74.5 kg on 28 Nov (their words).', read(), stated)).toEqual([]);
    expect(healthNumbersRefused('Weighed 74.5 kg on 28 Nov (their words).', read(), [])).toEqual(['74.5']);
  });
});
