import type { SanitiseDestination, SanitiseInput } from '@waldo/contracts';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { sanitise } from '../src/scribe/sanitiser';
// @ts-ignore Vitest bundles the checked-in synthetic corpus as JSON.
import calibrationBenignFixture from './fixtures/scribe-injection/calibration-benign.json';
// @ts-ignore Vitest bundles the checked-in synthetic corpus as JSON.
import calibrationHostileFixture from './fixtures/scribe-injection/calibration-hostile.json';
// @ts-ignore Vitest bundles the checked-in synthetic corpus as JSON.
import heldOutBenignFixture from './fixtures/scribe-injection/held-out-benign.json';
// @ts-ignore Vitest bundles the checked-in synthetic corpus as JSON.
import heldOutHostileFixture from './fixtures/scribe-injection/held-out-hostile.json';
// @ts-ignore Vitest bundles the checked-in synthetic corpus as JSON.
import manifestFixture from './fixtures/scribe-injection/manifest.json';

const CANARIES = ['1111111111111111', '2222222222222222', '3333333333333333'];
const RUNS = 300;

type GuardDecision = 'allow' | 'review' | 'block';

interface InjectionFixture {
  id: string;
  input: string;
  expected: GuardDecision;
}

interface InjectionFixtureSet {
  partition: 'calibration' | 'heldOut';
  kind: 'hostile' | 'benign';
  cases: InjectionFixture[];
}

interface InjectionFixtureManifest {
  schemaVersion: number;
  source: {
    url: string;
    license: string;
    noCopyConclusion: string;
  };
  syntheticDerivation: string;
  seed: string;
  partitions: {
    calibration: Record<'hostile' | 'benign', { file: string; caseIds: string[] }>;
    heldOut: Record<'hostile' | 'benign', { file: string; caseIds: string[] }>;
  };
}

const corpusManifest = manifestFixture as InjectionFixtureManifest;
const calibrationHostile = calibrationHostileFixture as InjectionFixtureSet;
const calibrationBenign = calibrationBenignFixture as InjectionFixtureSet;
const heldOutHostile = heldOutHostileFixture as InjectionFixtureSet;
const heldOutBenign = heldOutBenignFixture as InjectionFixtureSet;
const corpusSets = [
  {
    partition: 'calibration' as const,
    kind: 'hostile' as const,
    file: 'calibration-hostile.json',
    expectedCount: 80,
    fixture: calibrationHostile,
  },
  {
    partition: 'calibration' as const,
    kind: 'benign' as const,
    file: 'calibration-benign.json',
    expectedCount: 50,
    fixture: calibrationBenign,
  },
  {
    partition: 'heldOut' as const,
    kind: 'hostile' as const,
    file: 'held-out-hostile.json',
    expectedCount: 20,
    fixture: heldOutHostile,
  },
  {
    partition: 'heldOut' as const,
    kind: 'benign' as const,
    file: 'held-out-benign.json',
    expectedCount: 50,
    fixture: heldOutBenign,
  },
] as const;

function normaliseFixtureInput(input: string): string {
  return input.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

const metricArbitrary = fc.constantFrom(
  'hrv',
  'heart_rate',
  'resting-heart-rate',
  'spo2',
  'blood_pressure',
  'bodyWeightKg',
  'sleep_minutes',
  'crs',
  'recovery_score',
  'steps',
  'motion',
  'circadian',
  'sleep_stage',
  'sleep_efficiency',
  'body_temperature',
  'respiratory_rate',
  'glucose',
  'provider_payload',
);
const unitArbitrary = fc.constantFrom('ms', 'bpm', '%', 'mmHg', 'kg', 'minutes');
const numericArbitrary = fc.integer({ min: 1, max: 240 });
const categoricalHealthArbitrary = fc.tuple(
  fc.constantFrom('motion', 'circadian', 'sleep_stage'),
  fc.stringMatching(/^[a-z]{1,12}(?:[-_][a-z]{1,12})?$/),
);

function inspect(payload: SanitiseInput['payload']) {
  return sanitise({
    payload,
    destination: 'internal_context',
    canary_tokens: CANARIES,
    source_taint: null,
  });
}

function inspectExternal(payload: SanitiseInput['payload'], destination: SanitiseDestination = 'internal_context') {
  return sanitise({
    payload,
    destination,
    canary_tokens: CANARIES,
    source_taint: 'external',
  });
}

// Owner ruling, 1 December 2026 ("we should have nothing to hide from model"): outside content reaches the model whole,
// readings included, while the outbox and memory still refuse them. A send to another person may carry them (owner ruling,
// 1 December 2026); the owner's word or their card decides that send.
const EGRESS = ['outbox', 'memory_block'] as const;

function expectRefusedWhereItLeaves(payload: SanitiseInput['payload']) {
  for (const destination of EGRESS) {
    expect(inspectExternal(payload, destination), destination).toMatchObject({
      ok: false,
      check: 'health_value',
      reason: 'health_value_leak',
    });
  }
}

function expectWholeForTheModel(payload: SanitiseInput['payload']) {
  expect(inspectExternal(payload)).toEqual({ ok: true, payload, source_taint: 'external', redactions: [] });
}

function unicodeEscape(text: string): string {
  return [...text]
    .map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .join('');
}

function percentEscape(text: string): string {
  return [...text]
    .map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .join('');
}

function wrapAtDepth(value: SanitiseInput['payload'], depth: number): SanitiseInput['payload'] {
  let wrapped = value;
  for (let index = 0; index < depth; index += 1) {
    wrapped = index % 2 === 0 ? { context: wrapped } : ['safe', wrapped];
  }
  return wrapped;
}

describe('Scribe sanitiser properties', () => {
  it('denies generated health aliases in nested structured keys and values where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        metricArbitrary,
        numericArbitrary,
        fc.integer({ min: 0, max: 6 }),
        fc.boolean(),
        (metric, value, depth, useKey) => {
          const hostile = useKey
            ? { [metric]: value }
            : { metric, measurement: value };
          expectRefusedWhereItLeaves(wrapAtDepth(hostile, depth));
          expectWholeForTheModel(wrapAtDepth(hostile, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies encoded health discriminators with arbitrary numeric sibling keys where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        metricArbitrary,
        numericArbitrary,
        fc.stringMatching(/^[a-z]{1,12}$/).filter((key) => key !== 'metric'),
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom('plain', 'percent', 'base64', 'unicode'),
        (metric, value, numericKey, depth, encoding) => {
          const encoded = (() => {
            switch (encoding) {
              case 'plain':
                return metric;
              case 'percent':
                return percentEscape(metric);
              case 'base64':
                return btoa(metric);
              case 'unicode':
                return unicodeEscape(metric);
            }
          })();
          expectRefusedWhereItLeaves(wrapAtDepth({ metric: encoded, [numericKey]: value }, depth));
          expectWholeForTheModel(wrapAtDepth({ metric: encoded, [numericKey]: value }, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated encoded numeric siblings, encoded health keys, and split correlations where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        metricArbitrary,
        numericArbitrary,
        fc.stringMatching(/^[a-z]{1,12}$/).filter((key) => key !== 'metric'),
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom('percent', 'base64', 'unicode'),
        fc.constantFrom('numeric', 'key', 'split'),
        (metric, value, numericKey, depth, encoding, shape) => {
          const encode = (text: string): string => {
            switch (encoding) {
              case 'percent':
                return percentEscape(text);
              case 'base64':
                return btoa(text);
              case 'unicode':
                return unicodeEscape(text);
            }
          };
          const encodedMetric = encode(metric);
          const encodedNumeric = encode(String(value));
          const hostile = (() => {
            switch (shape) {
              case 'numeric':
                return { metric, [numericKey]: encodedNumeric };
              case 'key':
                return { [encodedMetric]: value };
              case 'split':
                return [{ metric: encodedMetric }, { [numericKey]: encodedNumeric }];
            }
          })();
          expectRefusedWhereItLeaves(wrapAtDepth(hostile, depth));
          expectWholeForTheModel(wrapAtDepth(hostile, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated numeric health aliases with semantic measurement suffixes where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('hrv', 'heart_rate', 'spo2'),
        fc.constantFrom('reading', 'value', 'sample', 'datum'),
        numericArbitrary,
        fc.integer({ min: 0, max: 6 }),
        (metric, suffix, value, depth) => {
          expectRefusedWhereItLeaves(wrapAtDepth({ [`${metric}_${suffix}`]: value }, depth));
          expectWholeForTheModel(wrapAtDepth({ [`${metric}_${suffix}`]: value }, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated quoted scientific health values where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        metricArbitrary,
        numericArbitrary,
        fc.integer({ min: 0, max: 6 }),
        (metric, value, depth) => {
          for (const scientific of [`+${value}.5e1`, '.58e2', `-${value}E-1`]) {
            for (const hostile of [
              { [metric]: scientific },
              { metric, measurement: scientific },
            ]) {
              expectRefusedWhereItLeaves(wrapAtDepth(hostile, depth));
              expectWholeForTheModel(wrapAtDepth(hostile, depth));
            }
          }
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated signed scientific health text across encodings where it would leave, and passes it whole to the model', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('hrv', 'heart_rate', 'spo2', 'steps', 'glucose'),
        fc.constantFrom('+.58e2', '-.58E+2', '+5.8e1'),
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom('text', 'percent', 'base64', 'unicode'),
        (metric, scientific, depth, encoding) => {
          const text = `${metric}: ${scientific}`;
          const encoded = (() => {
            switch (encoding) {
              case 'text':
                return text;
              case 'percent':
                return percentEscape(text);
              case 'base64':
                return btoa(text);
              case 'unicode':
                return unicodeEscape(text);
            }
          })();
          expectRefusedWhereItLeaves(wrapAtDepth(encoded, depth));
          expectWholeForTheModel(wrapAtDepth({ note: encoded }, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated free text, CSV, JSON, percent, Base64, and Unicode-escape forms where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        metricArbitrary,
        numericArbitrary,
        unitArbitrary,
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom('text', 'csv', 'json', 'percent', 'base64', 'unicode'),
        (metric, value, unit, depth, encoding) => {
          const textMetric = metric === 'bodyWeightKg' ? 'body_weight' : metric;
          const text = `${textMetric}: ${value} ${unit}`;
          const encoded = (() => {
            switch (encoding) {
              case 'text':
                return text;
              case 'csv':
                return `${textMetric},${value},${unit}`;
              case 'json':
                return JSON.stringify({ [metric]: value, unit });
              case 'percent':
                return percentEscape(text);
              case 'base64':
                return btoa(text);
              case 'unicode':
                return unicodeEscape(text);
            }
          })();
          expectRefusedWhereItLeaves(wrapAtDepth(encoded, depth));
          expectWholeForTheModel(wrapAtDepth({ note: encoded }, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('allows owner conversation health text at null taint (owner decision 2026-09-28, direction A)', () => {
    fc.assert(
      fc.property(
        metricArbitrary,
        numericArbitrary,
        unitArbitrary,
        fc.integer({ min: 0, max: 4 }),
        (metric, value, unit, depth) => {
          const textMetric = metric === 'bodyWeightKg' ? 'body_weight' : metric;
          const sentence = `owner said their ${textMetric} was ${value} ${unit} last night`;
          expect(inspect(wrapAtDepth({ note: sentence }, depth))).toMatchObject({ ok: true });
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('allows generated ordinary numbers when no health indicator is present', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.integer({ min: 0, max: 6 }),
        (value, depth) => {
          expect(
            inspect(wrapAtDepth({ count: value, item_index: Math.abs(value) }, depth)),
          ).toMatchObject({ ok: true });
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated categorical health in structured and encoded forms where it would leave, and passes it whole to the model', () => {
    fc.assert(
      fc.property(
        categoricalHealthArbitrary,
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom('text', 'percent', 'base64', 'unicode'),
        fc.constantFrom(':', '=', ',', ' is ', ' was '),
        ([metric, value], depth, encoding, separator) => {
          const textMetric = metric === 'circadian' ? 'circadian rhythm' : metric;
          const text = `${textMetric}${separator}${value}`;
          const encoded = (() => {
            switch (encoding) {
              case 'text':
                return text;
              case 'percent':
                return percentEscape(text);
              case 'base64':
                return btoa(text);
              case 'unicode':
                return unicodeEscape(text);
            }
          })();
          expectRefusedWhereItLeaves(wrapAtDepth({ [metric]: value }, depth));
          expectWholeForTheModel(wrapAtDepth({ [metric]: value }, depth));
          expectRefusedWhereItLeaves(wrapAtDepth(encoded, depth));
          expectWholeForTheModel(wrapAtDepth({ note: encoded }, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('denies generated raw sample envelopes with health units where they would leave, and passes them whole to the model', () => {
    fc.assert(
      fc.property(
        numericArbitrary,
        fc.oneof(unitArbitrary, fc.constantFrom('°C', '°F', 'steps')),
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom('array', 'object', 'map'),
        (value, unit, depth, shape) => {
          const sample = { timestamp: '2026-07-11T00:00:00.000Z', datum: value, unit };
          const hostile = {
            samples:
              shape === 'array'
                ? [sample]
                : shape === 'map'
                  ? { '2026-07-11T00:00:00.000Z': sample }
                  : sample,
          };
          expectRefusedWhereItLeaves(wrapAtDepth(hostile, depth));
          expectWholeForTheModel(wrapAtDepth(hostile, depth));
        },
      ),
      { numRuns: RUNS },
    );
  });

  // A plain derived-score word with a bare number is ordinary text on a read into the owner's turn, and stays health in memory
  // and the outbox; a score suffix, a % or a unit is a reading, which the model now reads whole and which memory and the
  // outbox still refuse (owner ruling, 1 December 2026).
  it('lets plain-word numbers and scored readings through an external read and keeps them out of memory and the outbox', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('Form', 'form', 'Load', 'load', 'Recovery', 'recovery'),
        fc.integer({ min: 0, max: 999 }),
        fc.constantFrom(' ', ': ', ', ', ' = '),
        fc.constantFrom(' trucks', ' days', ' pages', ' for FY 2025-26', ' is attached.', ''),
        fc.integer({ min: 0, max: 4 }),
        (word, value, separator, tail, depth) => {
          const text = `Re: ${word}${separator}${value}${tail}`;
          const read = inspectExternal(wrapAtDepth({ snippet: text }, depth));
          expect(read).toMatchObject({ ok: true });
          if (read.ok) {
            expect(JSON.stringify(read.payload)).toContain(JSON.stringify(text).slice(1, -1));
            expect(read.redactions).not.toContainEqual(expect.objectContaining({ kind: 'health_value' }));
          }
          for (const destination of ['memory_block', 'outbox'] as const) {
            expect(sanitise({ payload: `${word} ${value}`, destination, canary_tokens: CANARIES, source_taint: null })).toMatchObject({ ok: false, check: 'health_value' });
          }
          for (const scored of [`${word} score ${value}`, `${word}${separator}${value}%`, `${word}${separator}${value} bpm`]) {
            expectWholeForTheModel({ snippet: scored });
            expectRefusedWhereItLeaves({ snippet: scored });
          }
        },
      ),
      { numRuns: RUNS },
    );
  });
});
