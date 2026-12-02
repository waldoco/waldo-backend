import { HEALTH_SCORE_INPUTS, HEALTH_SIGNAL_NAMES, HEALTH_SIGNALS } from '@waldo/contracts';
import { HEALTH_MORE_MEAN_SIGNALS_V1, HEALTH_MORE_POINT_SIGNALS_V1, HEALTH_MORE_SIGNALS_V1, HEALTH_MORE_SUM_SIGNALS_V1, healthSampleV1Schema } from '../../contracts/src/app/health-ingest';
import { describe, expect, it } from 'vitest';
import { SIGNALS as READ_SIGNALS } from '../src/tools/live/health';
import { INGEST_SIGNALS, INGEST_UNITS, SAMPLE_CHECK_SIGNALS, SERIES_READ_SIGNALS, WRITER_USED_SIGNALS } from './support/migration-lists';

// One registry of health signal names (packages/contracts/src/health/signals.ts). Every list elsewhere either types against it
// or is checked here: a kind the phone may send but the database refuses, or a score name the writer refuses, stops uploads or
// scores for every owner who has it, and nothing but a failed write says so.
const sorted = (names: readonly string[]) => [...names].sort();
const moreUnits: Readonly<Record<string, { unit: string }>> = { ...HEALTH_MORE_SUM_SIGNALS_V1, ...HEALTH_MORE_MEAN_SIGNALS_V1, ...HEALTH_MORE_POINT_SIGNALS_V1 };
// A kind's unit in the app contract: the literal of a one-kind variant, or the table's unit for the revision-22 kinds that share a variant.
const contractUnit = new Map(healthSampleV1Schema.options.flatMap(option => {
  const signal = option.shape.signal as { value?: string; options?: readonly string[] };
  const unit = option.shape.unit as { value?: string };
  return (signal.options ?? [signal.value!]).map(name => [name, moreUnits[name]?.unit ?? unit.value] as const);
}));

describe('the health signal registry', () => {
  it.each([
    ['health_samples check', SAMPLE_CHECK_SIGNALS],
    ['health_ingest', INGEST_SIGNALS],
    ['health_series_read', SERIES_READ_SIGNALS],
  ])('%s holds exactly the registry\'s kinds', (_list, names) => {
    expect(names.file).toMatch(/^\d{14}_[a-z_0-9]+\.sql$/);
    expect(sorted(names)).toEqual(sorted(HEALTH_SIGNAL_NAMES));
  });

  it('gives each kind the database\'s unit the app contract\'s unit, and a window only to an hourly kind', () => {
    expect(sorted([...INGEST_UNITS.keys()])).toEqual(sorted(HEALTH_SIGNAL_NAMES));
    for (const signal of HEALTH_SIGNAL_NAMES) {
      expect({ signal, unit: INGEST_UNITS.get(signal)?.unit }).toEqual({ signal, unit: contractUnit.get(signal) });
      expect({ signal, windowed: INGEST_UNITS.get(signal)?.windowed }).toEqual({ signal, windowed: HEALTH_SIGNALS[signal].grain === 'hour' });
    }
  });

  it('is what the derived-row writer admits as a score\'s used signals', () => {
    expect(sorted(WRITER_USED_SIGNALS)).toEqual(sorted(Object.keys(HEALTH_SCORE_INPUTS)));
  });

  // The kinds of revision 22 are stored and come back from the series read with their own keys under detail; get_health and
  // query_health do not read them yet. This list is that gap and shrinks to nothing when the read tool takes them.
  it('leaves no stored kind the read tool cannot read, except the revision-22 kinds still waiting on it', () => {
    const readable = new Set(Object.values(READ_SIGNALS).map(spec => spec.stored));
    const waiting = new Set<string>(HEALTH_MORE_SIGNALS_V1);
    expect(HEALTH_SIGNAL_NAMES.filter(signal => !readable.has(signal) && !waiting.has(signal))).toEqual([]);
    expect([...waiting].filter(signal => readable.has(signal as never))).toEqual([]);
  });
});
