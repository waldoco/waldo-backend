import { describe, expect, it } from 'vitest';
import { storedFormOf } from '../src/health/producer';
import { dailyScoresFor } from '../src/health/scores';
import { confidenceBand } from '../src/health/scores/form-c';
import { goldenProducerCases, producerPayloads } from './support/health-golden';

// Owner ruling 17: with HEALTH_FORM_V11 the stored row's Form is form.v11, in the keys the row writer already accepts (no
// migration), with Form's own confidence, and it is the Form the screen reads. Synthetic owners only.
type Row = Record<string, Record<string, unknown>> & { day: string };
// The closed lists waldo.health_context_write checks (20261116130000_health_form_curve.sql).
const PILLAR_KEYS = ['score', 'zone', 'drivers', 'confidence', 'algorithm_version', 'activation', 'hrv_method', 'baseline', 'used'];
const USED_SIGNALS = ['sleep', 'hrv', 'resting_heart_rate', 'sleep_midpoint', 'daylight', 'movement', 'stress', 'calendar', 'tasks', 'messages', 'physical_load', 'steps'];
const rows = async (formV11: string | undefined) =>
  (await producerPayloads(dailyScoresFor('1', formV11), goldenProducerCases.apple_mature_with_calendar!, { scoreParts: true })).map(payload => JSON.parse(payload) as Row);

describe('form.v11 on the stored row', () => {
  it('is written as a candidate in the row writer\'s own keys, with no parts, and is the Form the screen reads', async () => {
    const written = await rows('1');
    const forms = written.map(row => row.form!).filter(form => !('reason' in form));
    expect(forms.length).toBeGreaterThan(0);
    for (const row of written) {
      const form = row.form!;
      if ('reason' in form) continue;
      expect(Object.keys(form).every(key => PILLAR_KEYS.includes(key))).toBe(true);
      expect(form).toMatchObject({ algorithm_version: 'form.v11', activation: 'candidate_unaccepted' });
      expect(form.confidence as number).toBeGreaterThanOrEqual(0);
      expect(form.confidence as number).toBeLessThanOrEqual(1);
      const used = form.used as { signals: string[] };
      expect(used.signals.length).toBeGreaterThan(0);
      expect(used.signals.every(signal => USED_SIGNALS.includes(signal))).toBe(true);
      expect((row.components as Record<string, unknown> | undefined)?.form).toBeUndefined();
      // The screen's Form is this row's score, and its confidence word is this row's number in the one band.
      const stored = storedFormOf({ scores: row }, row.day)!;
      expect(stored.score).toBe(form.score);
      expect(confidenceBand(stored.confidence)).toBe(confidenceBand(form.confidence as number));
    }
  });

  it('stays form.v10 with the switch off', async () => {
    for (const row of await rows(undefined)) if (!('reason' in row.form!)) expect(row.form!.algorithm_version).toBe('form.v10');
  });
});
