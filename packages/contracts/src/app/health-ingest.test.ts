import { describe, expect, it } from 'vitest';
import {
  appHealthRoutesV1, checkHealthChangeV1, HEALTH_BASELINE_REVISION_V1, HEALTH_COACH_REVISION_V1, HEALTH_NUTRITION_REVISION_V1, HEALTH_OBSERVED_PEAK_REVISION_V1, HEALTH_WEAR_SENSOR_REVISION_V1, HEALTH_WEAR_ALL_DAY_REVISION_V1, HEALTH_WEAR_PACKAGE_V1, HEALTH_INGEST_MAX_REQUEST_BYTES_V1, HEALTH_CONSENT_VERSION_V1, HEALTH_PER_SAMPLE_REVISION_V1, HEALTH_PROVIDER_CONSENT_VERSION_V1, HEALTH_PROVIDER_REVISION_V1, HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1,
  HEALTH_WEAR_SLEEP_REVISION_V1, HEALTH_PROVIDER_SCORES_REVISION_V1, HEALTH_PROVIDER_SCORE_SIGNALS_V1, HEALTH_PROVIDER_SIGNALS_V1, HEALTH_MORE_KINDS_REVISION_V1, HEALTH_CONTRACT_REVISION_V1, healthSleepStageTotalsV1Schema,
  healthApiErrorV1Schema, healthBaselineV1Schema, healthChangeRejectionReasonV1Schema, healthDriverPhraseV1Schema, healthEnergyWindowV1Schema, healthConsentChangeV1Schema, healthConsentGrantV1Schema,
  healthConsentListV1Schema, healthConsentVersionV1, healthConsentWithdrawV1Schema, healthIngestEnvelopeV1Schema, healthIngestReceiptV1Schema, healthIngestV1Schema, healthSampleV1Schema,
  HEALTH_SCORES_HISTORY_REVISION_V1, healthScoresHistoryQueryV1Schema, healthScoresHistoryResponseV1Schema,
  healthScoresQueryV1Schema, healthScoresResponseV1Schema, healthScoresV1Schema, healthSettingsV1Schema, reduceSleepContextV2,
  HEALTH_SLEEP_NEED_MAX_MINUTES_V1, HEALTH_SLEEP_NEED_MIN_MINUTES_V1,
  HEALTH_PARTS_REVISION_V1, healthPartKeysV1, healthPartsV1Schema, healthScoresHistoryV1Schema, healthUsualListV1Schema, healthUsualSignalV1Schema, healthUsualV1Schema,
  healthFormPartV1Schema, healthPartBaselineV1Schema, healthPartDirectionV1Schema, healthPartUnavailableReasonV1Schema, healthRecoveryPartV1Schema, healthSleepPartV1Schema,
  healthUsualMethodV1Schema, healthWeightPartV1Schema, healthGroupKeyV1Schema, healthPartGroupV1Schema, healthGroupKeysV1,
  HEALTH_PASSIVE_LOAD_REVISION_V1, HEALTH_DAY_LOAD_V2_VERSION_V1, healthDayLoadPassiveReasonV1Schema, healthSignalV1Schema,
  HEALTH_BODY_DAY_REVISION_V1, healthDayLoadBandV1Schema, healthDayLoadMethodV1Schema, healthDayLoadV1Schema, healthStressBandV1Schema, healthStressCurveV1Schema, healthStressHourReasonV1Schema, stressBandOf,
} from './health-ingest';

const grant = { request_id: 'health-consent-001', source: 'apple', purpose: 'storage_compute', version: HEALTH_CONSENT_VERSION_V1, expected_epoch: 0, age_attested_18_plus: true };
const common = { sample_id: 'HK:sample-1', revision: 1, day: '2026-10-10', start_at: '2026-10-10T06:00:00+05:30', end_at: '2026-10-10T06:05:00+05:30', utc_offset_minutes: 330 };
const hour = { ...common, start_at: '2026-10-10T06:00:00+05:30', end_at: '2026-10-10T07:00:00+05:30' };
const sleep = { ...common, signal: 'sleep_duration', unit: 'minutes', value: 420 };
const batch = { request_id: 'health-upload-001', source: 'apple', consent_epoch: 1, timezone: 'Asia/Kolkata', anchor_before: null, anchor_after: 'opaque-anchor-1', samples: [sleep], deletions: [] };
const rejected = (schema: { safeParse(input: unknown): { success: boolean } }, inputs: unknown[]) => inputs.forEach(input => expect(schema.safeParse(input).success, JSON.stringify(input)).toBe(false));

describe('health consent', () => {
  it('needs exact source, purpose, copy version and an explicit 18+ attestation, and never an owner identity', () => {
    expect(healthConsentGrantV1Schema.safeParse(grant).success).toBe(true);
    rejected(healthConsentGrantV1Schema, [{ ...grant, source: '*' }, { ...grant, source: 'oura' }, { ...grant, purpose: 'all' }, { ...grant, version: String(HEALTH_CONSENT_VERSION_V1) }, { ...grant, version: HEALTH_CONSENT_VERSION_V1 - 1 }, { ...grant, age_attested_18_plus: false }, { ...grant, owner_id: 'other-owner' }, { ...grant, expected_epoch: -1 }, { ...grant, request_id: 'short' }]);
    expect(healthConsentWithdrawV1Schema.safeParse({ request_id: 'withdraw-health-1', source: 'samsung', purpose: 'model_processing', expected_epoch: 1 }).success).toBe(true);
  });
  it('takes every source the app can read and the one provider the backend syncs, and no other vendor', () => {
    for (const source of ['apple', 'samsung', 'health_connect', 'whoop'] as const) expect(healthConsentGrantV1Schema.safeParse({ ...grant, source, version: healthConsentVersionV1(source) }).success, source).toBe(true);
    rejected(healthConsentGrantV1Schema, [{ ...grant, source: 'garmin' }, { ...grant, source: 'oura' }]);
  });
  it('carries the copy version that names intraday window summaries for a device source and the WHOOP-specific notice for WHOOP', () => {
    expect([HEALTH_CONSENT_VERSION_V1, HEALTH_PROVIDER_CONSENT_VERSION_V1, HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1]).toEqual([2, 6, 6]);
    expect((['apple', 'samsung', 'health_connect', 'whoop'] as const).map(healthConsentVersionV1)).toEqual([2, 2, 2, 6]);
  });
  it('lets a WHOOP grant name copy 4, which a build still shows, or copy 6, and nothing else', () => {
    for (const version of [4, 6]) expect(healthConsentGrantV1Schema.safeParse({ ...grant, source: 'whoop', version }).success, `whoop ${version}`).toBe(true);
    rejected(healthConsentGrantV1Schema, [5, 7, 2, 3].map(version => ({ ...grant, source: 'whoop', version })));
    expect(healthConsentListV1Schema.safeParse({ consents: [{ consent_class: 'health_processing', source: 'whoop', purpose: 'model_processing', version: 6, status: 'granted', epoch: 1, granted_at: '2026-10-10T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' }] }).success).toBe(true);
  });
  it('ties a grant to the copy of its own source: WHOOP on the device copy, or a device source on the WHOOP copy, is refused', () => {
    expect(healthConsentGrantV1Schema.safeParse({ ...grant, source: 'whoop', version: HEALTH_PROVIDER_CONSENT_VERSION_V1 }).success).toBe(true);
    rejected(healthConsentGrantV1Schema, [{ ...grant, source: 'whoop' }, { ...grant, source: 'whoop', version: HEALTH_CONSENT_VERSION_V1 }, { ...grant, version: HEALTH_PROVIDER_CONSENT_VERSION_V1 }, { ...grant, source: 'whoop', version: 5 }]);
  });
  // A stored grant keeps the version it was written on. After a copy change, reading it back must still work (the list, a
  // withdraw's answer, a replayed grant), while a new grant must name the current version.
  it('reads back every version its source has had, and still writes only the current one', () => {
    const row = { consent_class: 'health_processing', source: 'whoop', purpose: 'storage_compute', version: HEALTH_PROVIDER_CONSENT_VERSION_V1, status: 'granted', epoch: 1, granted_at: '2026-10-10T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' };
    for (const version of [2, 3, 4, 6]) expect(healthConsentListV1Schema.safeParse({ consents: [{ ...row, version }] }).success, `whoop ${version}`).toBe(true);
    expect(healthConsentListV1Schema.safeParse({ consents: [{ ...row, source: 'apple', version: 2 }] }).success).toBe(true);
    expect(healthConsentChangeV1Schema.safeParse({ consent: { ...row, version: 2 }, replayed: true, deletion_routed: false }).success).toBe(true);
    // Never a version the source has not had: not the next one, not another source's, not an invalid one.
    rejected(healthConsentListV1Schema, [{ consents: [{ ...row, version: 5 }] }, { consents: [{ ...row, source: 'apple', version: 3 }] }, { consents: [{ ...row, version: 1 }] }, { consents: [{ ...row, version: 2.5 }] }]);
    // New writes stay strict: a WHOOP grant on an earlier version is refused.
    rejected(healthConsentGrantV1Schema, [{ ...grant, source: 'whoop', version: 2 }, { ...grant, source: 'whoop', version: 3 }]);
  });
  it('reports state, list and change receipts strictly', () => {
    const state = { consent_class: 'health_processing', source: 'apple', purpose: 'storage_compute', version: HEALTH_CONSENT_VERSION_V1, status: 'granted', epoch: 1, granted_at: '2026-10-10T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' };
    expect(healthConsentListV1Schema.safeParse({ consents: [state] }).success).toBe(true);
    expect(healthConsentChangeV1Schema.safeParse({ consent: state, replayed: false, deletion_routed: false }).success).toBe(true);
    rejected(healthConsentChangeV1Schema, [{ consent: { ...state, status: 'maybe' }, replayed: false, deletion_routed: false }, { consent: state, replayed: false }, { consent: { ...state, extra: 1 }, replayed: false, deletion_routed: false }]);
  });
});

describe('health samples', () => {
  it('validates units, finite value domains and chronological bounds', () => {
    expect(healthSampleV1Schema.safeParse(sleep).success).toBe(true);
    rejected(healthSampleV1Schema, [{ ...sleep, unit: 'hours' }, { ...sleep, value: -1 }, { ...sleep, value: Infinity }, { ...sleep, value: 1441 }, { ...sleep, start_at: '2026-10-10T07:00:00+05:30' }, { ...sleep, utc_offset_minutes: 900 }, { ...sleep, utc_offset_minutes: 1.5 }, { ...sleep, signal: 'unknown_metric' }, { ...sleep, owner_id: 'forged' }]);
    const { utc_offset_minutes: _offset, ...withoutOffset } = sleep;
    expect(healthSampleV1Schema.safeParse(withoutOffset).success).toBe(false);
  });
  it('labels every HRV reading rmssd or sdnn and refuses anything else', () => {
    const hrv = { ...common, signal: 'overnight_hrv', unit: 'milliseconds', value: 52 };
    expect(healthSampleV1Schema.safeParse({ ...hrv, method: 'rmssd' }).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...hrv, method: 'sdnn' }).success).toBe(true);
    rejected(healthSampleV1Schema, [hrv, { ...hrv, method: 'pnn50' }, { ...hrv, method: 'rmssd', value: 0 }]);
    const window = { ...hour, signal: 'hrv_window', unit: 'milliseconds', value: 41, method: 'rmssd', n_beats: 300 };
    expect(healthSampleV1Schema.safeParse(window).success).toBe(true);
    const { n_beats: _beats, ...native } = window;
    expect(healthSampleV1Schema.safeParse(native).success).toBe(true);
    rejected(healthSampleV1Schema, [{ ...window, method: undefined }, { ...window, n_beats: 2 }, { ...window, n_beats: 1.5 }, { ...window, beats: [800, 810] }]);
  });
  it('accepts intraday window summaries and nothing beat-to-beat', () => {
    const accepted = [
      { ...hour, signal: 'heart_rate_window', unit: 'beats_per_minute', value: 72, min: 60, max: 95, n_samples: 12 },
      { ...common, signal: 'spo2', unit: 'percent', value: 97 },
      { ...common, signal: 'respiratory_rate', unit: 'breaths_per_minute', value: 14.5 },
      { ...hour, signal: 'steps_window', unit: 'count', value: 1200 },
      { ...hour, signal: 'active_energy_window', unit: 'kilocalories', value: 85.5 },
      { ...hour, signal: 'daylight_duration', unit: 'minutes', value: 35 },
      { ...hour, signal: 'movement_duration', unit: 'minutes', value: 12 },
      { ...common, signal: 'workout', unit: 'minutes', value: 42, activity: 'running', energy_kcal: 410 },
    ];
    for (const sample of accepted) expect(healthSampleV1Schema.safeParse(sample).success, sample.signal).toBe(true);
    rejected(healthSampleV1Schema, [
      { ...accepted[0], min: 80 }, { ...accepted[0], max: 70 }, { ...accepted[0], ibi_ms: [800, 790] }, { ...accepted[0], series: [{ t: 1, bpm: 70 }] },
      { ...accepted[1], value: 120 }, { ...accepted[2], value: 0 }, { ...accepted[3], value: 1.5 }, { ...accepted[3], value: -1 }, { ...accepted[4], unit: 'joules' }, { ...accepted[5], value: 61 }, { ...accepted[6], value: 61 }, { ...accepted[7], activity: '' }, { ...accepted[5], context_ref: 'ctx' }, { ...accepted[6], method: 'daylight_duration' },
    ]);
  });
  it('keeps window signals to fixed local-hour buckets, so a window id never depends on when it was read', () => {
    const steps = { ...hour, signal: 'steps_window', unit: 'count', value: 100 };
    expect(healthSampleV1Schema.safeParse(steps).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...steps, start_at: '2026-10-10T00:30:00Z', end_at: '2026-10-10T01:30:00Z', utc_offset_minutes: 0 }).success).toBe(false);
    expect(healthSampleV1Schema.safeParse({ ...steps, start_at: '2026-10-10T01:00:00Z', end_at: '2026-10-10T02:00:00Z', utc_offset_minutes: 0 }).success).toBe(true);
    rejected(healthSampleV1Schema, [
      { ...steps, end_at: '2026-10-10T06:30:00+05:30' }, { ...steps, end_at: '2026-10-10T08:00:00+05:30' }, { ...steps, start_at: '2026-10-10T06:15:00+05:30', end_at: '2026-10-10T07:15:00+05:30' },
      { ...steps, utc_offset_minutes: 0 }, { ...steps, start_at: '2026-10-10T07:00:00+05:30', end_at: '2026-10-10T06:00:00+05:30' },
    ]);
    for (const signal of ['heart_rate_window', 'hrv_window', 'active_energy_window']) {
      const base = { ...hour, signal, ...(signal === 'heart_rate_window' ? { unit: 'beats_per_minute', value: 70, min: 60, max: 80, n_samples: 5 } : signal === 'hrv_window' ? { unit: 'milliseconds', value: 40, method: 'rmssd' } : { unit: 'kilocalories', value: 9 }) };
      expect(healthSampleV1Schema.safeParse(base).success, signal).toBe(true);
      expect(healthSampleV1Schema.safeParse({ ...base, end_at: '2026-10-10T06:20:00+05:30' }).success, signal).toBe(false);
    }
    expect(healthSampleV1Schema.safeParse({ ...common, signal: 'spo2', unit: 'percent', value: 96 }).success).toBe(true);
  });
  it('preserves native producer origin without treating the read API as a vendor', () => {
    const origin = { read_api: 'healthkit', source_bundle_id: 'com.example.other-source', source_package_name: null, source_version: '2', source_revision: 'rev-2', device_ref: `sha256:${'2'.repeat(64)}`, recording_method: 'automatic' };
    expect(healthSampleV1Schema.parse({ ...sleep, origin })).toEqual({ ...sleep, origin });
    rejected(healthSampleV1Schema, [{ ...sleep, origin: { ...origin, recording_method: 'inferred' } }, { ...sleep, origin: { ...origin, owner_id: 'forged' } }, { ...sleep, origin: { ...origin, device_ref: 'raw-device-name' } }]);
    expect(healthSampleV1Schema.parse(sleep)).not.toHaveProperty('origin');
    for (const recording_method of ['automatic', 'active', 'manual', 'unknown']) expect(healthSampleV1Schema.safeParse({ ...sleep, origin: { ...origin, recording_method } }).success, recording_method).toBe(true);
    rejected(healthSampleV1Schema, [2, true, false, 0].map(recording_method => ({ ...sleep, origin: { ...origin, recording_method } })));
  });
});

// The Apple Watch wellness tier (ADR-0081 amendment, AW-1). Every value here is synthetic.
describe('watch wellness signals', () => {
  const temperature = { ...common, signal: 'wrist_temperature', unit: 'celsius', method: 'absolute', value: 34.2 };
  const walking = { ...common, signal: 'walking_heart_rate_average', unit: 'beats_per_minute', value: 101 };
  const fitness = { ...common, signal: 'vo2_max', unit: 'ml_per_kg_min', value: 41.5 };
  const cardioRecovery = { ...common, signal: 'heart_rate_recovery', unit: 'beats_per_minute', value: 24 };
  const mindful = { ...common, signal: 'mindful_duration', unit: 'minutes', value: 10 };

  it('takes sleeping wrist temperature, walking heart rate, VO2 max, one-minute heart-rate recovery and mindful minutes', () => {
    for (const sample of [temperature, { ...temperature, method: 'baseline_delta', value: -0.4 }, walking, fitness, cardioRecovery, mindful]) {
      expect(healthSampleV1Schema.safeParse(sample).success, `${sample.signal} ${JSON.stringify(sample.value)}`).toBe(true);
    }
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: [temperature, walking, fitness, cardioRecovery, mindful] }).success).toBe(true);
  });
  it('keeps each temperature method to its own scale, so a Fahrenheit reading or a delta labelled absolute is refused', () => {
    rejected(healthSampleV1Schema, [
      { ...temperature, value: 95 }, { ...temperature, value: 0.5 }, { ...temperature, method: 'baseline_delta', value: 34.2 }, { ...temperature, method: 'baseline_delta', value: 5.5 },
      { ...temperature, method: undefined }, { ...temperature, method: 'skin' }, { ...temperature, unit: 'fahrenheit' }, { ...temperature, value: Number.NaN },
    ]);
  });
  it('bounds the others as unit-mistake catches, never as medical thresholds', () => {
    rejected(healthSampleV1Schema, [
      { ...walking, value: 0 }, { ...walking, value: 301 }, { ...walking, unit: 'count' },
      { ...fitness, value: 5 }, { ...fitness, value: 95 }, { ...fitness, unit: 'ml_per_min' },
      { ...cardioRecovery, value: -1 }, { ...cardioRecovery, value: 121 },
      { ...mindful, value: -1 }, { ...mindful, value: 1441 }, { ...mindful, unit: 'seconds' }, { ...mindful, method: 'breathe' },
    ]);
  });
  it('lets a deletion name every new signal', () => {
    const deletions = ['wrist_temperature', 'walking_heart_rate_average', 'vo2_max', 'heart_rate_recovery', 'mindful_duration'].map((signal, index) => ({ sample_id: `HK:gone-${index}`, signal, revision: 2 }));
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: [], deletions }).success).toBe(true);
  });
  it('checks a new signal per sample like any other, so a newer build loses only the bad reading', () => {
    expect(checkHealthChangeV1('sample', 0, temperature)).toEqual({ ok: true, change: temperature });
    expect(checkHealthChangeV1('sample', 1, { ...temperature, value: 95 })).toEqual({ ok: false, rejection: { change: 'sample', index: 1, signal: 'wrist_temperature', reason: 'invalid_sample' } });
  });
});

// Sleep stages (reducer v2). The phone and the backend run the same reducer, so the totals cannot drift.
describe('sleep stages', () => {
  const at = (clock: string, day = '2026-10-10') => `${day}T${clock}:00+05:30`;
  const ids = ['HK:bed', 'HK:s1', 'HK:s2', 'HK:s3', 'HK:s4', 'HK:s5'];
  const interval = (contributor_id: string, from: string, to: string, kind: string, stage?: string, fromDay = '2026-10-10', toDay = '2026-10-10') =>
    ({ contributor_id, start_at: at(from, fromDay), end_at: at(to, toDay), kind, ...(stage ? { stage } : {}) });
  // 23:00 to 06:30 across midnight: 120 light, 60 deep, 20 awake, 60 REM, 190 unstaged asleep.
  const night = [
    interval('HK:bed', '22:50', '06:40', 'in_bed', undefined, '2026-10-09'),
    interval('HK:s1', '23:00', '01:00', 'asleep', 'light', '2026-10-09'),
    interval('HK:s2', '01:00', '02:00', 'asleep', 'deep'),
    interval('HK:s3', '02:00', '02:20', 'awake'),
    interval('HK:s4', '02:20', '03:20', 'asleep', 'rem'),
    interval('HK:s5', '03:20', '06:30', 'asleep'),
  ];
  const context = (intervals: unknown[], reducer_version = 'asleep-interval-union.v2') =>
    ({ source_ref: 'HK:watch', session_ref: 'HK:night-10', waking_day: '2026-10-10', reducer_version, contributor_ids: ids, intervals });
  const stages = { light: 120, deep: 60, rem: 60, unspecified: 190, awake: 20 };
  const staged = { ...common, sample_id: 'HK:night-10:sleep_duration', start_at: at('23:00', '2026-10-09'), end_at: at('06:30'), signal: 'sleep_duration', unit: 'minutes', method: 'asleep_duration', value: 430, sleep_context: context(night), stages };

  it('reduces asleep to the union of asleep time, each stage to its own union, and awake to waking time inside the night only', () => {
    expect(reduceSleepContextV2(context(night) as never)).toEqual({ asleep: 430, ...stages });
    // Awake time before the first sleep, after the last, or under an asleep interval is not time awake in the night.
    const edges = [...night, interval('HK:s5', '06:30', '06:50', 'awake'), interval('HK:s3', '22:40', '23:00', 'awake', undefined, '2026-10-09', '2026-10-09'), interval('HK:s3', '00:50', '01:10', 'awake')];
    expect(reduceSleepContextV2(context(edges) as never)).toEqual({ asleep: 430, ...stages });
    // Two intervals of one stage that overlap count once.
    const repeated = [...night, interval('HK:s1', '00:00', '00:30', 'asleep', 'light')];
    expect(reduceSleepContextV2(context(repeated) as never)).toEqual({ asleep: 430, ...stages });
    expect(reduceSleepContextV2(context([night[0]]) as never)).toEqual({ asleep: 0, light: 0, deep: 0, rem: 0, unspecified: 0, awake: 0 });
  });
  it('takes a staged night whose totals are the reducer output, to within a minute', () => {
    expect(healthSampleV1Schema.safeParse(staged).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...staged, value: 429.6, stages: { ...stages, light: 119.6 } }).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...staged, method: undefined }).success).toBe(true);
    // The other readings of the night may carry the same context.
    expect(healthSampleV1Schema.safeParse({ ...common, signal: 'sleep_efficiency', unit: 'ratio', value: 0.91, sleep_context: context(night) }).success).toBe(true);
  });
  it('refuses totals that disagree with their intervals, and stages without the intervals they come from', () => {
    rejected(healthSampleV1Schema, [
      { ...staged, stages: { ...stages, deep: 75 } }, { ...staged, stages: { ...stages, awake: 0 } }, { ...staged, value: 440 },
      { ...staged, stages: undefined }, { ...staged, sleep_context: undefined }, { ...staged, sleep_context: context(night.map(({ stage: _stage, ...rest }) => (rest.kind === 'awake' ? { ...rest, kind: 'asleep' } : rest)), 'asleep-interval-union.v1') },
      { ...staged, method: 'time_in_bed' }, { ...staged, stages: { ...stages, core: 10 } }, { ...staged, stages: { ...stages, rem: -1 } },
    ]);
  });
  it('refuses two differently staged intervals that overlap, with no rule to pick one', () => {
    const clash = [...night.slice(0, 2), interval('HK:s2', '00:50', '02:00', 'asleep', 'deep'), ...night.slice(3)];
    expect(reduceSleepContextV2(context(clash) as never)).toBeNull();
    rejected(healthSampleV1Schema, [{ ...staged, sleep_context: context(clash) }, { ...common, signal: 'sleep_efficiency', unit: 'ratio', value: 0.9, sleep_context: context(clash) }]);
    const unstagedUnderStage = [...night, interval('HK:s5', '01:30', '01:40', 'asleep')];
    rejected(healthSampleV1Schema, [{ ...staged, sleep_context: context(unstagedUnderStage) }]);
  });
  it('keeps reducer v1 exactly as it was: no stage, no awake interval', () => {
    const v1 = night.filter(entry => entry.kind !== 'awake').map(({ stage: _stage, ...rest }) => rest);
    expect(healthSampleV1Schema.safeParse({ ...sleep, sleep_context: context(v1, 'asleep-interval-union.v1') }).success).toBe(true);
    rejected(healthSampleV1Schema, [
      { ...sleep, sleep_context: context(night, 'asleep-interval-union.v1') },
      { ...sleep, sleep_context: context([...v1, interval('HK:s3', '02:00', '02:20', 'awake')], 'asleep-interval-union.v1') },
      { ...sleep, sleep_context: context(v1, 'asleep-interval-union.v1'), stages },
      { ...sleep, sleep_context: context(night, 'asleep-interval-union.v3') },
    ]);
  });
  it('gives a stage only to asleep time, and keeps every interval inside the contributors it names', () => {
    rejected(healthSampleV1Schema, [
      { ...staged, sleep_context: context([...night, interval('HK:s3', '02:00', '02:20', 'awake', 'light')]) },
      { ...staged, sleep_context: context([...night, interval('HK:bed', '22:50', '23:00', 'in_bed', 'rem', '2026-10-09', '2026-10-09')]) },
      { ...staged, sleep_context: context([...night, interval('HK:s1', '23:00', '01:00', 'asleep', 'core', '2026-10-09')]) },
      { ...staged, sleep_context: context([...night, interval('HK:other', '02:00', '02:20', 'awake')]) },
      { ...staged, sleep_context: context([...night, interval('HK:s3', '02:20', '02:00', 'awake')]) },
    ]);
  });
});

describe('health ingest batch', () => {
  it('allows a zero-change acknowledged anchor advance and caps combined changes at 128', () => {
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: [] }).success).toBe(true);
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: Array.from({ length: 128 }, () => sleep) }).success).toBe(true);
    rejected(healthIngestV1Schema, [{ ...batch, samples: Array.from({ length: 128 }, () => sleep), deletions: [{ sample_id: 'deleted-1', signal: 'sleep_duration', revision: 2 }] }]);
  });
  it('rejects forged owner fields, malformed zones and old-protocol payload blobs', () => {
    rejected(healthIngestV1Schema, [{ ...batch, user_id: 'forged' }, { ...batch, timezone: 'not a zone!' }, { ...batch, timezone: '' }, { ...batch, readings: [{ value: 420 }] }, { ...batch, consent_epoch: -1 }, { ...batch, source: 'garmin' }, { ...batch, anchor_after: '' }]);
    expect(healthIngestV1Schema.safeParse({ ...batch, timezone: 'UTC' }).success).toBe(true);
    expect(healthIngestV1Schema.safeParse({ ...batch, timezone: 'America/Argentina/Buenos_Aires' }).success).toBe(true);
  });
  it('lets the current hour grow by revision and a deletion name its exact revision', () => {
    const grown = { ...hour, signal: 'steps_window', unit: 'count', value: 5000, revision: 1_790_000_000 };
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: [grown], deletions: [{ sample_id: 'HK:gone', signal: 'steps_window', revision: 1_790_000_100 }] }).success).toBe(true);
  });
  it('matches the receipt to the request it answers', () => {
    const receipt = { request_id: batch.request_id, source: 'apple', consent_epoch: 1, accepted: 1, deleted: 0, ignored: 0, anchor_after: 'opaque-anchor-1', replayed: false };
    expect(healthIngestReceiptV1Schema.safeParse(receipt).success).toBe(true);
    rejected(healthIngestReceiptV1Schema, [{ ...receipt, accepted: -1 }, { ...receipt, replayed: 'no' }, { ...receipt, extra: 1 }]);
  });
});

// Health revision 3: each change in a batch is checked on its own. A client that names it gets the good changes stored and
// the bad ones listed by position, kind of reading and a closed reason, never by value.
describe('per-sample rejection', () => {
  const receipt = { request_id: batch.request_id, source: 'apple', consent_epoch: 1, accepted: 1, deleted: 0, ignored: 0, anchor_after: 'opaque-anchor-1', replayed: false };
  it('is health revision 3, after the provider rows of revision 2', () => {
    expect([HEALTH_PROVIDER_REVISION_V1, HEALTH_PER_SAMPLE_REVISION_V1]).toEqual([2, 3]);
  });
  it('reads the envelope strictly and leaves each change to be checked on its own', () => {
    const changes = [sleep, { signal: 'insulin_dose', value: 'x' }, 7, null];
    expect(healthIngestEnvelopeV1Schema.safeParse({ ...batch, samples: changes, deletions: [{ nonsense: true }] }).success).toBe(true);
    // The server sets the per-sample mode itself; a client cannot name it, or any other key.
    rejected(healthIngestEnvelopeV1Schema, [
      { ...batch, rejection: 'per_sample' }, { ...batch, user_id: 'forged' }, { ...batch, request_id: 'short' }, { ...batch, source: 'garmin' },
      { ...batch, timezone: 'not a zone!' }, { ...batch, samples: {} }, { ...batch, samples: Array.from({ length: 128 }, () => sleep), deletions: [{}] },
    ]);
  });
  it('passes a valid change through and names a bad one by position, kind of reading and reason only', () => {
    expect(checkHealthChangeV1('sample', 0, sleep)).toEqual({ ok: true, change: sleep });
    const deletion = { sample_id: 'HK:gone', signal: 'spo2', revision: 3 };
    expect(checkHealthChangeV1('deletion', 0, deletion)).toEqual({ ok: true, change: deletion });
    expect(checkHealthChangeV1('sample', 4, { ...sleep, value: 1441 })).toEqual({ ok: false, rejection: { change: 'sample', index: 4, signal: 'sleep_duration', reason: 'invalid_sample' } });
    expect(checkHealthChangeV1('sample', 5, { ...sleep, signal: 'insulin_dose', unit: 'mmol_per_l' })).toEqual({ ok: false, rejection: { change: 'sample', index: 5, signal: null, reason: 'unsupported_signal' } });
    expect(checkHealthChangeV1('deletion', 1, { ...deletion, signal: 'insulin_dose' })).toEqual({ ok: false, rejection: { change: 'deletion', index: 1, signal: null, reason: 'unsupported_signal' } });
    expect(checkHealthChangeV1('deletion', 2, { ...deletion, revision: -1 })).toEqual({ ok: false, rejection: { change: 'deletion', index: 2, signal: 'spo2', reason: 'invalid_sample' } });
    for (const hostile of [null, 7, 'sleep', [], { signal: 42 }, { signal: '__proto__' }, { ...sleep, extra: 'x' }, { ...sleep, unit: 'hours' }]) {
      const verdict = checkHealthChangeV1('sample', 0, hostile);
      expect(verdict.ok, JSON.stringify(hostile)).toBe(false);
      if (!verdict.ok) expect(Object.keys(verdict.rejection).sort()).toEqual(['change', 'index', 'reason', 'signal']);
    }
  });
  it('carries a rejection list on the receipt only as positions, kinds and closed reasons', () => {
    const rejection = { change: 'sample', index: 3, signal: 'spo2', reason: 'invalid_sample' };
    expect(healthIngestReceiptV1Schema.safeParse({ ...receipt, rejected: [] }).success).toBe(true);
    expect(healthIngestReceiptV1Schema.safeParse({ ...receipt, rejected: [rejection, { ...rejection, change: 'deletion', index: 0, signal: null, reason: 'unsupported_signal' }, { ...rejection, reason: 'revision_conflict' }] }).success).toBe(true);
    rejected(healthIngestReceiptV1Schema, [
      { ...receipt, rejected: [{ ...rejection, value: 97 }] }, { ...receipt, rejected: [{ ...rejection, index: 128 }] }, { ...receipt, rejected: [{ ...rejection, index: -1 }] },
      { ...receipt, rejected: [{ ...rejection, reason: 'too_high' }] }, { ...receipt, rejected: [{ ...rejection, signal: 'insulin_dose' }] },
      { ...receipt, rejected: Array.from({ length: 129 }, () => rejection) },
    ]);
    expect(healthChangeRejectionReasonV1Schema.options).toEqual(['invalid_sample', 'unsupported_signal', 'revision_conflict']);
  });
});

// Health Connect on Android, mapped per docs/app/HEALTH_CONNECT_MAPPING_2026-10-21.md. The wire is the same as HealthKit's;
// these pin the HC shapes the app sends so a change that refuses one fails here first.
describe('health connect uploads', () => {
  const hc = { read_api: 'health_connect', source_bundle_id: null, source_package_name: 'com.example.ringapp', source_version: null, source_revision: null, device_ref: null, recording_method: 'automatic', manufacturer: 'Example', product_type: 'RING', client_record_version: 3 };
  const hcBatch = { ...batch, source: 'health_connect', timezone: 'Europe/Berlin' };
  const night = { ...common, day: '2026-10-10', start_at: '2026-10-09T23:10:00+02:00', end_at: '2026-10-10T06:40:00+02:00', utc_offset_minutes: 120 };
  const stages = { source_ref: 'hc:session-9', session_ref: 'hc:session-9', waking_day: '2026-10-10', reducer_version: 'asleep-interval-union.v1', contributor_ids: ['hc:session-9'],
    intervals: [{ contributor_id: 'hc:session-9', start_at: '2026-10-09T23:10:00+02:00', end_at: '2026-10-09T23:25:00+02:00', kind: 'in_bed' }, { contributor_id: 'hc:session-9', start_at: '2026-10-09T23:25:00+02:00', end_at: '2026-10-10T06:40:00+02:00', kind: 'asleep' }] };

  it('takes a staged sleep session, an RMSSD reading, resting heart rate and an hour of steps with their HC origin', () => {
    const samples = [
      { ...night, sample_id: 'hc:session-9:sleep_duration', origin: hc, sleep_context: stages, signal: 'sleep_duration', unit: 'minutes', method: 'asleep_duration', value: 435 },
      { ...night, sample_id: 'hc:session-9:overnight_hrv', origin: hc, signal: 'overnight_hrv', unit: 'milliseconds', method: 'rmssd', value: 42 },
      { ...common, sample_id: 'hc:rhr-4', origin: { ...hc, recording_method: 'unknown' }, signal: 'resting_heart_rate', unit: 'beats_per_minute', method: 'unknown', value: 58 },
      { ...hour, sample_id: 'hc:steps:2026-10-10T06', revision: 1_790_000_000, origin: { ...hc, recording_method: 'active' }, signal: 'steps_window', unit: 'count', value: 830 },
    ];
    expect(healthIngestV1Schema.safeParse({ ...hcBatch, samples }).success).toBe(true);
    // A deleted record names the signal each derived reading carried; the app keeps the record type beside the id.
    expect(healthIngestV1Schema.safeParse({ ...hcBatch, deletions: ['sleep_duration', 'sleep_efficiency', 'sleep_midpoint'].map(signal => ({ sample_id: `hc:session-9:${signal}`, signal, revision: 1_790_000_100 })) }).success).toBe(true);
  });

  it('refuses HC values the app must map first: an integer recording method, a bare deletion id and an unlabelled HRV', () => {
    rejected(healthIngestV1Schema, [
      { ...hcBatch, samples: [{ ...sleep, origin: { ...hc, recording_method: 2 } }] },
      { ...hcBatch, deletions: [{ sample_id: 'hc:session-9:sleep_duration', revision: 1 }] },
      { ...hcBatch, samples: [{ ...night, sample_id: 'hc:hrv-1', origin: hc, signal: 'overnight_hrv', unit: 'milliseconds', value: 42 }] },
      { ...hcBatch, source: 'google_fit' },
    ]);
  });
});

describe('health scores read', () => {
  const available = (zone: string, algorithm_version: string) => ({ state: 'available', score: 71.5, zone, algorithm_version, activation: 'candidate_unaccepted', confidence: 0.8, hrv_method: null });
  const scores = {
    day: '2026-10-10', timezone: 'Asia/Kolkata', compiled_at: '2026-10-10T07:00:00Z', freshness: 'fresh',
    recovery: { ...available('solid', 'recovery.candidate.v1'), hrv_method: 'rmssd' }, form: { state: 'unavailable', reason: 'intraday_inputs_unavailable' }, weight: { state: 'unavailable', reason: 'calendar_demand_unavailable' },
  };
  it('returns each pillar with its value, meaning-bearing zone, version, confidence and the row compile time', () => {
    expect(healthScoresV1Schema.safeParse(scores).success).toBe(true);
    expect(healthScoresV1Schema.safeParse({ ...scores, form: available('energized', 'form.candidate.v1'), weight: available('heavy', 'weight.candidate.v1') }).success).toBe(true);
  });
  it('states absence explicitly instead of a zero or a missing pillar', () => {
    expect(healthScoresV1Schema.safeParse({ ...scores, recovery: { state: 'unavailable', reason: 'no_readings' } }).success).toBe(true);
    rejected(healthScoresV1Schema, [{ ...scores, recovery: { state: 'unavailable' } }, { ...scores, recovery: { state: 'unavailable', reason: 'made_up' } }, { ...scores, recovery: undefined }, { ...scores, recovery: { ...available('solid', 'recovery.candidate.v1'), score: null } }]);
  });
  it('refuses a zone from another pillar vocabulary, so direction cannot be confused', () => {
    rejected(healthScoresV1Schema, [
      { ...scores, recovery: available('heavy', 'recovery.candidate.v1') }, { ...scores, recovery: available('high', 'recovery.candidate.v1') },
      { ...scores, weight: available('excellent', 'weight.candidate.v1') }, { ...scores, weight: available('low', 'weight.candidate.v1') }, { ...scores, form: available('mixed', 'form.candidate.v1') },
    ]);
  });
  it('bounds the score, the confidence and the HRV method', () => {
    rejected(healthScoresV1Schema, [{ ...scores, recovery: { ...scores.recovery, score: 101 } }, { ...scores, recovery: { ...scores.recovery, score: -1 } }, { ...scores, recovery: { ...scores.recovery, confidence: 1.5 } }, { ...scores, recovery: { ...scores.recovery, hrv_method: 'pnn50' } }, { ...scores, freshness: 'old' }]);
  });
  it('shows a score without a zone word while its bands are not ratified', () => {
    expect(healthScoresV1Schema.safeParse({ ...scores, recovery: { ...scores.recovery, zone: null } }).success).toBe(true);
    rejected(healthScoresV1Schema, [{ ...scores, recovery: { ...scores.recovery, zone: 'unknown' } }, { ...scores, recovery: { ...scores.recovery, zone: undefined } }]);
  });
  it('carries sleep debt in its own states, so a missing night or a missing key never reads as zero', () => {
    const version = { algorithm_version: 'sleep-debt.candidate.v1', activation: 'candidate_unaccepted' };
    const debt = { state: 'available', debt_minutes: 630, need_basis: 'own_average', ...version };
    for (const sleep_debt of [{ state: 'unavailable', reason: 'missing_sleep' }, { state: 'partial', confidence: 0.6, ...version }, debt, { ...debt, debt_minutes: 0, need_basis: 'owner_confirmed' }]) {
      expect(healthScoresV1Schema.safeParse({ ...scores, sleep_debt }).success, JSON.stringify(sleep_debt)).toBe(true);
    }
    expect(healthScoresResponseV1Schema.safeParse({ ...scores, sleep_debt: debt }).success).toBe(true);
    rejected(healthScoresV1Schema, [
      { ...scores, sleep_debt: null }, { ...scores, sleep_debt: { state: 'unavailable' } }, { ...scores, sleep_debt: { state: 'unavailable', reason: 'made_up' } },
      { ...scores, sleep_debt: { state: 'partial', confidence: 0.6, debt_minutes: 630, ...version } }, { ...scores, sleep_debt: { state: 'partial', confidence: 1.5, ...version } },
      { ...scores, sleep_debt: { ...debt, need_basis: undefined } }, { ...scores, sleep_debt: { ...debt, need_basis: 'guessed' } }, { ...scores, sleep_debt: { ...debt, zone: 'heavy' } },
      { ...scores, sleep_debt: { ...debt, debt_minutes: -1 } }, { ...scores, sleep_debt: { ...debt, debt_minutes: 20_161 } }, { ...scores, sleep_debt: { ...debt, debt_minutes: null } },
      { ...scores, sleep_debt: { ...debt, algorithm_version: 'sleep debt' } }, { ...scores, sleep_debt: { ...debt, activation: 'live' } },
    ]);
  });
  it('answers a day with no row as unavailable with a reason, not as an error or a zero', () => {
    for (const reason of ['not_linked', 'consent_required', 'consent_withdrawn', 'no_readings']) expect(healthScoresResponseV1Schema.safeParse({ state: 'unavailable', day: '2026-10-10', reason }).success).toBe(true);
    expect(healthScoresResponseV1Schema.safeParse({ state: 'unavailable', day: null, reason: 'not_linked' }).success).toBe(true);
    expect(healthScoresResponseV1Schema.safeParse(scores).success).toBe(true);
    rejected(healthScoresResponseV1Schema, [
      { state: 'unavailable', day: '2026-10-10' }, { state: 'unavailable', day: '2026-10-10', reason: 'baseline_immature' },
      { state: 'unavailable', day: '2026-10-10', reason: 'no_readings', recovery: scores.recovery }, { state: 'available', day: '2026-10-10', reason: 'no_readings' },
    ]);
  });
  it('takes an optional local day, nothing else', () => {
    expect(healthScoresQueryV1Schema.safeParse({}).success).toBe(true);
    expect(healthScoresQueryV1Schema.safeParse({ day: '2026-10-10' }).success).toBe(true);
    rejected(healthScoresQueryV1Schema, [{ day: '10/10/2026' }, { day: '2026-10-10', owner: 'x' }]);
  });
});

describe('health scores history (revision 4)', () => {
  const available = { state: 'available', score: 71.5, zone: 'solid', algorithm_version: 'recovery.v5', activation: 'accepted', confidence: 0.6, hrv_method: 'rmssd' };
  const baseline = { state: 'provisional', personal_days: 6, needed: 14, prior: 'adults' };
  const entry = (day: string, over: Record<string, unknown> = {}) => ({
    day, recovery: available, form: { state: 'unavailable', reason: 'baseline_immature' }, weight: { state: 'unavailable', reason: 'calendar_demand_unavailable' }, ...over,
  });
  const week = (days: string[], over: Record<string, unknown> = {}) => ({ state: 'available', window_days: 7, from: '2026-10-04', to: '2026-10-10', days: days.map(day => entry(day)), ...over });

  it('is served from the baseline revision, which names the pillar shape it carries', () => {
    expect(HEALTH_SCORES_HISTORY_REVISION_V1).toBe(HEALTH_BASELINE_REVISION_V1);
  });
  it('takes exactly one window, of 7, 30 or 90 days', () => {
    for (const days of ['7', '30', '90']) expect(healthScoresHistoryQueryV1Schema.safeParse({ days }).success, days).toBe(true);
    rejected(healthScoresHistoryQueryV1Schema, [{}, { days: '14' }, { days: '0' }, { days: '91' }, { days: '07' }, { days: ' 7' }, { days: 7 }, { days: '7', from: '2026-10-01' }, { days: '7.0' }, { days: '' }, { days: ['7'] }]);
  });
  it('lists the days that have a row, oldest first, with gaps and never zeros', () => {
    for (const valid of [
      week([]), week(['2026-10-04', '2026-10-06', '2026-10-10']), week(['2026-10-10']),
      { ...week(['2026-10-10']), days: [entry('2026-10-10', { recovery: { ...available, baseline }, backfilled: true })] },
      { ...week(['2026-10-10']), days: [entry('2026-10-10', { form: { ...available, zone: 'steady', algorithm_version: 'form.v9' } })] },
      week(['2026-09-12', '2026-10-10'], { window_days: 30, from: '2026-09-11', to: '2026-10-10' }),
      week(['2026-10-10'], { window_days: 90, from: '2026-07-13', to: '2026-10-10' }),
    ]) expect(healthScoresHistoryResponseV1Schema.safeParse(valid).success, JSON.stringify(valid).slice(0, 140)).toBe(true);
    for (const reason of ['not_linked', 'consent_required', 'consent_withdrawn', 'no_readings'])
      expect(healthScoresHistoryResponseV1Schema.safeParse({ state: 'unavailable', day: null, reason }).success, reason).toBe(true);
  });
  it('carries the pillars and the baseline label, and nothing else of the day', () => {
    const day = entry('2026-10-10');
    expect(Object.keys(day).sort()).toEqual(['day', 'form', 'recovery', 'weight']);
    rejected(healthScoresHistoryResponseV1Schema, [
      week(['2026-10-10'], { days: [{ ...day, freshness: 'fresh' }] }), week(['2026-10-10'], { days: [{ ...day, drivers: [] }] }), week(['2026-10-10'], { days: [{ ...day, sleep_debt: { state: 'unavailable', reason: 'missing_sleep' } }] }),
      week(['2026-10-10'], { days: [{ ...day, timezone: 'Asia/Kolkata' }] }), week(['2026-10-10'], { days: [{ ...day, backfilled: false }] }), week(['2026-10-10'], { days: [{ ...day, backfilled: 'yes' }] }),
      week(['2026-10-10'], { days: [{ ...day, recovery: { state: 'available', score: 0 } }] }), week(['2026-10-10'], { days: [{ ...day, recovery: { ...available, baseline: { ...baseline, state: 'learning' } } }] }),
      week(['2026-10-10'], { days: [{ ...day, recovery: { ...available, raw: 41 } }] }),
    ]);
  });
  it('refuses days outside the window, out of order or repeated, more days than the window, and a window it could not have been asked for', () => {
    rejected(healthScoresHistoryResponseV1Schema, [
      week(['2026-10-03']), week(['2026-10-11']), week(['2026-10-06', '2026-10-05']), week(['2026-10-05', '2026-10-05']),
      week([], { window_days: 7, from: '2026-10-03', to: '2026-10-10' }), week([], { window_days: 7, from: '2026-10-05', to: '2026-10-10' }), week([], { window_days: 14 }),
      week([], { from: '2026-10-10', to: '2026-10-04' }), week([], { window_days: 30 }), week([], { state: 'partial' }), week([], { total: 0 }),
      { state: 'available', from: '2026-10-04', to: '2026-10-10', days: [] }, { ...week([]), days: undefined },
      week(Array.from({ length: 8 }, (_, i) => `2026-10-${String(i + 3).padStart(2, '0')}`)),
      { state: 'unavailable', day: null, reason: 'consent_withdrawn', days: [] }, { state: 'unavailable', day: '2026-10-10', reason: 'consent_withdrawn' }, { state: 'unavailable', day: null, reason: 'baseline_immature' },
    ]);
  });
  it('never holds more than 90 entries', () => {
    const from = '2026-07-13';
    const ninety = Array.from({ length: 90 }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
    expect(healthScoresHistoryResponseV1Schema.safeParse(week(ninety, { window_days: 90, from, to: ninety[89] })).success).toBe(true);
    expect(healthScoresHistoryResponseV1Schema.safeParse(week([...ninety, '2026-10-11'], { window_days: 90, from, to: '2026-10-11' })).success).toBe(false);
  });
});

describe('health settings', () => {
  it('holds the owner\'s stated sleep need in whole minutes, in the range the score engine trusts, or none', () => {
    expect([HEALTH_SLEEP_NEED_MIN_MINUTES_V1, HEALTH_SLEEP_NEED_MAX_MINUTES_V1]).toEqual([360, 600]);
    for (const value of [{ sleep_need_minutes: 480 }, { sleep_need_minutes: 360 }, { sleep_need_minutes: 600 }, { sleep_need_minutes: null }]) {
      expect(healthSettingsV1Schema.safeParse(value).success, JSON.stringify(value)).toBe(true);
    }
    rejected(healthSettingsV1Schema, [{}, { sleep_need_minutes: 359 }, { sleep_need_minutes: 601 }, { sleep_need_minutes: 480.5 }, { sleep_need_minutes: '480' },
      { sleep_need_minutes: 480, owner_id: 'x' }, { sleep_need_hours: 8 }]);
  });
});

describe('health routes', () => {
  it('declares authenticated routes, an idempotency key on every write, and the streamed body bound', () => {
    expect(appHealthRoutesV1.map(route => `${route.method} ${route.path}`)).toEqual([
      'GET /app/v1/health/consents', 'POST /app/v1/health/consents', 'POST /app/v1/health/consents/withdraw', 'POST /app/v1/health/ingest', 'GET /app/v1/health/scores',
      'GET /app/v1/health/scores/history', 'GET /app/v1/health/settings', 'PUT /app/v1/health/settings',
    ]);
    for (const route of appHealthRoutesV1) {
      expect(route.authenticated).toBe(true);
      if (route.method === 'POST') { expect(route.idempotency_field).toBe('request_id'); expect(route.max_request_bytes).toBe(98_304); }
    }
  });
  it('names closed error codes and tolerates a bounded message the runtime may send', () => {
    expect(healthApiErrorV1Schema.safeParse({ error: 'consent_required' }).success).toBe(true);
    expect(healthApiErrorV1Schema.safeParse({ error: 'unavailable', message: 'try again later' }).success).toBe(true);
    rejected(healthApiErrorV1Schema, [{ error: 'anything else' }, { error: 'unavailable', message: 'x'.repeat(1001) }, { error: 'unavailable', detail: 'x' }, { error: 'unavailable', message: 7 }]);
  });
});

describe('health revision 4: baseline label, drivers and energy windows', () => {
  const available = { state: 'available', score: 71.5, zone: 'solid', algorithm_version: 'recovery.v5', activation: 'accepted', confidence: 0.6, hrv_method: 'rmssd' };
  const scores = {
    day: '2026-10-10', timezone: 'Asia/Kolkata', compiled_at: '2026-10-10T07:00:00Z', freshness: 'fresh',
    recovery: available, form: { state: 'unavailable', reason: 'baseline_immature' }, weight: { state: 'unavailable', reason: 'calendar_demand_unavailable' },
  };
  const baseline = { state: 'provisional', personal_days: 6, needed: 14, prior: 'adults' };
  const subjects = ['breathing rate', 'wrist temperature', 'blood oxygen', 'awake time in the night', 'walking heart rate'];
  it('is health revision 4, after per-sample rejection', () => {
    expect(HEALTH_BASELINE_REVISION_V1).toBe(4);
    expect(HEALTH_BASELINE_REVISION_V1).toBeGreaterThan(HEALTH_PER_SAMPLE_REVISION_V1);
  });
  it('labels a baseline as provisional or personal, with the days it has and the prior it leans on', () => {
    for (const label of [baseline, { ...baseline, state: 'personal', personal_days: 14 }, { ...baseline, personal_days: 0, prior: 'none' }, { ...baseline, prior: 'age_sex' }, { ...baseline, personal_days: 366 }]) {
      expect(healthBaselineV1Schema.safeParse(label).success, JSON.stringify(label)).toBe(true);
    }
    rejected(healthBaselineV1Schema, [
      { ...baseline, state: 'learning' }, { ...baseline, personal_days: -1 }, { ...baseline, personal_days: 367 }, { ...baseline, personal_days: 6.5 }, { ...baseline, needed: 7 },
      { ...baseline, prior: 'population' }, { ...baseline, needed: undefined }, { ...baseline, prior: undefined }, { ...baseline, mean: 52 }, 'provisional', null,
    ]);
  });
  it('lets only an available pillar carry a baseline, and a score without one stays valid', () => {
    expect(healthScoresV1Schema.safeParse(scores).success).toBe(true);
    expect(healthScoresV1Schema.safeParse({ ...scores, recovery: { ...available, baseline } }).success).toBe(true);
    rejected(healthScoresV1Schema, [
      { ...scores, recovery: { ...available, baseline: { ...baseline, state: 'learning' } } }, { ...scores, recovery: { ...available, baseline: null } },
      { ...scores, form: { state: 'unavailable', reason: 'baseline_immature', baseline } },
    ]);
  });
  it('names a driver only from the closed phrase list: five subjects, two directions, near or far', () => {
    const phrases = subjects.flatMap(subject => ['', ' far'].flatMap(far => ['above', 'below'].map(way => `${subject}${far} ${way} usual`)));
    expect(phrases).toHaveLength(20);
    expect([...healthDriverPhraseV1Schema.options].sort()).toEqual([...phrases].sort());
    for (const phrase of phrases) expect(healthDriverPhraseV1Schema.safeParse(phrase).success, phrase).toBe(true);
    rejected(healthDriverPhraseV1Schema, ['breathing rate high', 'resting heart rate above usual', 'breathing rate far far above usual', 'Breathing rate above usual', 'breathing rate above usual ', 'breathing rate 14 above usual', '', 7, null]);
  });
  it('carries at most eight drivers on the scores', () => {
    expect(healthScoresV1Schema.safeParse({ ...scores, drivers: ['wrist temperature far above usual', 'blood oxygen below usual'] }).success).toBe(true);
    expect(healthScoresV1Schema.safeParse({ ...scores, drivers: [] }).success).toBe(true);
    const nine = healthDriverPhraseV1Schema.options.slice(0, 9);
    rejected(healthScoresV1Schema, [{ ...scores, drivers: nine }, { ...scores, drivers: ['feeling tired'] }, { ...scores, drivers: 'blood oxygen below usual' }, { ...scores, drivers: null }]);
  });
  it('names a need that leans on the prior as blended_average, beside the two it had, and nothing else', () => {
    const version = { algorithm_version: 'sleep-debt.v2', activation: 'accepted' };
    const debt = { state: 'available', debt_minutes: 630, need_basis: 'blended_average', ...version };
    for (const need_basis of ['owner_confirmed', 'own_average', 'blended_average']) {
      expect(healthScoresV1Schema.safeParse({ ...scores, sleep_debt: { ...debt, need_basis } }).success, need_basis).toBe(true);
    }
    rejected(healthScoresV1Schema, [{ ...scores, sleep_debt: { ...debt, need_basis: 'blended' } }, { ...scores, sleep_debt: { ...debt, need_basis: 'Blended_Average' } }, { ...scores, sleep_debt: { ...debt, need_basis: 'population_average' } }, { ...scores, sleep_debt: { ...debt, need_basis: null } }]);
  });
  it('takes an energy window as two 24-hour clock times and a kind, and nothing else', () => {
    const window = { start: '09:30', end: '11:45', kind: 'peak' };
    for (const ok of [window, { start: '00:00', end: '23:59', kind: 'dip' }]) expect(healthEnergyWindowV1Schema.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
    rejected(healthEnergyWindowV1Schema, [
      { ...window, start: '9:30' }, { ...window, end: '24:00' }, { ...window, end: '11:60' }, { ...window, start: '09:30:00' }, { ...window, start: '9.30am' }, { ...window, kind: 'low' }, { ...window, kind: undefined }, { ...window, note: 'focus' },
    ]);
  });
  it('carries at most four windows on the scores', () => {
    const window = { start: '09:30', end: '11:45', kind: 'peak' };
    expect(healthScoresV1Schema.safeParse({ ...scores, windows: [window, { start: '14:00', end: '15:00', kind: 'dip' }] }).success).toBe(true);
    rejected(healthScoresV1Schema, [{ ...scores, windows: [window, window, window, window, window] }, { ...scores, windows: [{ start: 'noon', end: '13:00', kind: 'peak' }] }, { ...scores, windows: null }]);
  });
  // The installed build's schema is strict at every level, so what the backend keeps on its own row beside these (the sleep
  // debt's trend, the windows' version) is never part of the response.
  it('has no sleep debt trend and no windows version: a strict response refuses both', () => {
    const debt = { state: 'available', debt_minutes: 95, need_basis: 'blended_average', algorithm_version: 'sleep-debt.v2', activation: 'accepted' };
    expect(healthScoresV1Schema.safeParse({ ...scores, sleep_debt: debt }).success).toBe(true);
    rejected(healthScoresV1Schema, [{ ...scores, sleep_debt: { ...debt, trend: 'building' } }, { ...scores, windows: [], windows_version: 'energy-windows.v1' }]);
  });
});

// Health revision 5: what a coach needs from a workout, body composition and stand hours. Values are synthetic.
describe('health revision 5: workouts, body composition and stand hours', () => {
  const origin = { read_api: 'healthkit', source_bundle_id: 'com.apple.health.00000000-0000-0000-0000-000000000000', source_package_name: null, source_version: '11.1', source_revision: null, device_ref: null, recording_method: 'active', manufacturer: 'Apple Inc.', product_type: 'Watch7,5', client_record_version: null, sync_version: null };
  const session = { ...common, sample_id: 'HK:1F0E7C9A-0000-4000-8000-000000000001', start_at: '2026-10-10T06:00:00+05:30', end_at: '2026-10-10T07:00:00+05:30' };
  const workout = { ...session, signal: 'workout', unit: 'minutes', activity: 'running', value: 58 };
  const zones = { basis: 'heart_rate_reserve', lower_bounds_bpm: [120, 136, 151, 166], seconds: [300, 900, 1500, 600, 180] };
  const full = {
    ...workout, origin, energy_kcal: 640, distance_m: 12_400, elevation_gain_m: 85, avg_hr_bpm: 152, max_hr_bpm: 181, hr_zones: zones,
    running: { power_w: 285, cadence_spm: 176, stride_length_m: 1.21, vertical_oscillation_cm: 8.4, ground_contact_ms: 238 }, effort: { score: 7, method: 'rated' },
  };
  const ride = { ...workout, activity: 'cycling', distance_m: 41_000, cycling: { power_w: 212, cadence_rpm: 88 }, effort: { score: 6.4, method: 'estimated' } };
  const swim = { ...workout, activity: 'swimming', distance_m: 2_000, swimming: { strokes: 1_480 } };

  it('is health revision 5, after the baseline label', () => {
    expect(HEALTH_COACH_REVISION_V1).toBe(HEALTH_BASELINE_REVISION_V1 + 1);
  });
  it('keeps the old workout reading valid, so a build that sends type, minutes and energy only is unchanged', () => {
    expect(healthSampleV1Schema.safeParse(workout).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...workout, energy_kcal: 410 }).success).toBe(true);
  });
  it('takes a workout with distance, climb, heart rate, five zones and the effort score, and running, cycling or swimming metrics', () => {
    for (const sample of [full, ride, swim, { ...workout, hr_zones: { ...zones, basis: 'provider', lower_bounds_bpm: null } }, { ...workout, hr_zones: { ...zones, basis: 'max_heart_rate' } }]) {
      expect(healthSampleV1Schema.safeParse(sample).success, JSON.stringify(sample)).toBe(true);
    }
  });
  // Health revision 6: zones a phone builds on the highest heart rate it has seen in a workout, not a measured maximum, say so,
  // so the model can call them approximate. They name their bounds like any phone-built zones.
  it('takes zones on the highest observed workout peak from revision 6, with their bounds', () => {
    expect(HEALTH_OBSERVED_PEAK_REVISION_V1).toBe(HEALTH_COACH_REVISION_V1 + 1);
    expect(healthSampleV1Schema.safeParse({ ...workout, hr_zones: { ...zones, basis: 'observed_workout_peak' } }).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...workout, hr_zones: { ...zones, basis: 'observed_workout_peak', lower_bounds_bpm: null } }).success).toBe(false);
    expect(healthSampleV1Schema.safeParse({ ...workout, hr_zones: { ...zones, basis: 'observed_peak' } }).success).toBe(false);
  });
  it('refuses a workout whose heart rate, zones or effort cannot be one session', () => {
    rejected(healthSampleV1Schema, [
      { ...workout, avg_hr_bpm: 170, max_hr_bpm: 160 }, { ...workout, max_hr_bpm: 301 }, { ...workout, avg_hr_bpm: 0 },
      // The zones are five, with four rising lower bounds; their time fits inside the session (a minute's slack for clock edges).
      { ...workout, hr_zones: { ...zones, seconds: [300, 900, 1500, 600] } }, { ...workout, hr_zones: { ...zones, seconds: [300, 900, 1500, 600, 180, 60] } },
      { ...workout, hr_zones: { ...zones, lower_bounds_bpm: [120, 151, 136, 166] } }, { ...workout, hr_zones: { ...zones, seconds: [3600, 0, 0, 0, 61] } },
      { ...workout, hr_zones: { ...zones, seconds: [-1, 0, 0, 0, 0] } }, { ...workout, hr_zones: { ...zones, basis: 'apple_magic' } },
      { ...workout, hr_zones: { ...zones, lower_bounds_bpm: null } }, { ...workout, hr_zones: { ...zones, extra: 1 } },
      { ...workout, effort: { score: 0, method: 'rated' } }, { ...workout, effort: { score: 11, method: 'rated' } }, { ...workout, effort: { score: 5, method: 'felt' } },
      { ...workout, distance_m: -1 }, { ...workout, distance_m: 1_000_001 }, { ...workout, elevation_gain_m: 20_001 },
      { ...workout, running: { power_w: 2_001 } }, { ...workout, running: { cadence_spm: 301 } }, { ...workout, running: { stride_length_m: 5 } },
      { ...workout, running: { vertical_oscillation_cm: 31 } }, { ...workout, running: { ground_contact_ms: 2_001 } }, { ...workout, running: { pace: 4.5 } },
      { ...workout, cycling: { cadence_rpm: 251 } }, { ...workout, swimming: { strokes: -1 } }, { ...workout, swimming: { distance_m: 2_000 } },
      { ...workout, duration_minutes: 58 }, { ...workout, type: 'running' },
    ]);
  });
  it('takes body mass, body fat and lean mass as point readings, bounded as unit-mistake catches', () => {
    const mass = { ...common, signal: 'body_mass', unit: 'kilograms', value: 72.4 };
    const fat = { ...common, signal: 'body_fat_percentage', unit: 'percent', value: 14.2 };
    const lean = { ...common, signal: 'lean_body_mass', unit: 'kilograms', value: 61.9 };
    for (const sample of [mass, fat, lean]) expect(healthSampleV1Schema.safeParse(sample).success, sample.signal).toBe(true);
    rejected(healthSampleV1Schema, [
      { ...mass, value: 19 }, { ...mass, value: 401 }, { ...mass, unit: 'pounds' }, { ...fat, value: 1 }, { ...fat, value: 76 }, { ...fat, unit: 'ratio', value: 0.14 },
      { ...lean, value: 9 }, { ...lean, value: 251 },
    ]);
  });
  it('takes a stand hour as one local-hour bucket that stood or did not', () => {
    const stood = { ...hour, signal: 'stand_hour', unit: 'count', value: 1 };
    expect(healthSampleV1Schema.safeParse(stood).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...stood, value: 0 }).success).toBe(true);
    rejected(healthSampleV1Schema, [{ ...stood, value: 2 }, { ...stood, value: 0.5 }, { ...stood, ...common }, { ...stood, unit: 'minutes' }]);
  });
  it('lets a deletion name every new signal and checks each new reading on its own', () => {
    const deletions = ['body_mass', 'body_fat_percentage', 'lean_body_mass', 'stand_hour'].map((signal, index) => ({ sample_id: `HK:gone-${index}`, signal, revision: 2 }));
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: [], deletions }).success).toBe(true);
    expect(checkHealthChangeV1('sample', 2, { ...full, avg_hr_bpm: 190 })).toEqual({ ok: false, rejection: { change: 'sample', index: 2, signal: 'workout', reason: 'invalid_sample' } });
  });
  it('parses the pinned fixture the app lane builds against', async () => {
    const fixture = (await import('./fixtures/health-ingest-coach.v5.json')).default;
    expect(healthIngestV1Schema.safeParse(fixture.request).success).toBe(true);
    for (const [index, sample] of fixture.request.samples.entries()) expect(checkHealthChangeV1('sample', index, sample).ok, sample.sample_id).toBe(true);
  });
  it('fits a request of fully described workouts under the byte bound, so the app splits uploads by bytes and not only by count', () => {
    // Every character here is ASCII, so a string's length is its byte count.
    const bytes = (value: unknown) => JSON.stringify(value).length;
    const perWorkout = bytes(full);
    const fits = Math.floor((HEALTH_INGEST_MAX_REQUEST_BYTES_V1 - bytes({ ...batch, samples: [] })) / (perWorkout + 1));
    expect(perWorkout).toBeLessThan(1_024);
    expect(fits).toBeGreaterThanOrEqual(96);
    const request = { ...batch, samples: Array.from({ length: fits }, (_, i) => ({ ...full, sample_id: `HK:1F0E7C9A-0000-4000-8000-${String(i).padStart(12, '0')}` })) };
    expect(healthIngestV1Schema.safeParse(request).success).toBe(true);
    expect(bytes(request)).toBeLessThanOrEqual(HEALTH_INGEST_MAX_REQUEST_BYTES_V1);
  });
});

describe('health revision 7: nutrition from the phone\'s health store', () => {
  // One food entry as the store holds it, written by the owner's food app: energy, its grams and the meal, and never its name.
  const entry = { ...common, sample_id: 'HK:food-1', signal: 'nutrition', unit: 'kilocalories', value: 612, protein_g: 38.5, carbohydrate_g: 64, fat_g: 21.2, meal: 'lunch' };
  const night = { source_ref: 'Chicken salad from Joe', session_ref: 'HK:meal', waking_day: '2026-10-10', reducer_version: 'asleep-interval-union.v1', contributor_ids: ['HK:a'],
    intervals: [{ contributor_id: 'HK:a', start_at: common.start_at, end_at: common.end_at, kind: 'asleep' }] };
  it('is revision 7', () => expect(HEALTH_NUTRITION_REVISION_V1).toBe(7));
  it('has a night context that another signal takes, so the refusal below is the food entry\'s own', () => {
    expect(healthSampleV1Schema.safeParse({ ...common, signal: 'sleep_efficiency', unit: 'ratio', value: 0.91, sleep_context: night }).success).toBe(true);
  });
  it('takes a food entry with its energy, and its grams and meal when the store has them', () => {
    expect(healthSampleV1Schema.safeParse(entry).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...common, signal: 'nutrition', unit: 'kilocalories', value: 0 }).success).toBe(true);
    expect(healthSampleV1Schema.safeParse({ ...entry, meal: 'unknown' }).success).toBe(true);
  });
  it('refuses a unit or size mistake, a meal outside the five words, and a food name or any other text', () => {
    rejected(healthSampleV1Schema, [
      { ...entry, unit: 'kilojoules' }, { ...entry, value: 10_001 }, { ...entry, value: -1 }, { ...entry, protein_g: 1_001 }, { ...entry, carbohydrate_g: -1 },
      { ...entry, fat_g: Number.NaN }, { ...entry, meal: 'brunch' }, { ...entry, name: 'Chicken salad' }, { ...entry, sodium_mg: 400 },
      // A night's context is free text from the writing app, and a food entry never has a night.
      { ...entry, sleep_context: night },
    ]);
  });
  it('lets a deletion name nutrition and checks an entry on its own', () => {
    expect(healthIngestV1Schema.safeParse({ ...batch, samples: [entry], deletions: [{ sample_id: 'HK:food-0', signal: 'nutrition', revision: 2 }] }).success).toBe(true);
    expect(checkHealthChangeV1('sample', 1, { ...entry, meal: 'brunch' })).toEqual({ ok: false, rejection: { change: 'sample', index: 1, signal: 'nutrition', reason: 'invalid_sample' } });
  });
});

describe('health revision 13: parts of each score and the owner\'s usual', async () => {
  const fixture = (await import('./fixtures/health-scores-parts.v13.json')).default;
  const { scores, history } = fixture as unknown as { scores: Record<string, any>; history: Record<string, any> };
  const usualBand = scores.usual[0];
  const midnightBand = scores.usual.find((band: { signal: string }) => band.signal === 'sleep_midpoint');
  const hrvPart = scores.components.recovery[1];
  const sleepPart = scores.components.recovery[0];
  it('is health revision 13, above nutrition and every revision another open change holds (8 to 12)', () => {
    expect(HEALTH_PARTS_REVISION_V1).toBe(13);
    expect(HEALTH_PARTS_REVISION_V1).toBeGreaterThan(HEALTH_NUTRITION_REVISION_V1);
  });
  it('reads the fixture\'s scores and history, and the same body without the new keys', () => {
    expect(healthScoresV1Schema.safeParse(scores).success).toBe(true);
    expect(healthScoresResponseV1Schema.safeParse(scores).success).toBe(true);
    const { components: _components, usual: _usual, ...before } = scores;
    expect(healthScoresV1Schema.safeParse(before).success).toBe(true);
    expect(healthScoresHistoryV1Schema.safeParse(history).success).toBe(true);
    const { components: _day, ...oldDay } = history.days[0];
    expect(healthScoresHistoryV1Schema.safeParse({ ...history, days: [oldDay] }).success).toBe(true);
  });
  it('has parts whose points add up to the pillar\'s score once rounded, and shares that add up to one', () => {
    for (const pillar of ['recovery', 'form', 'weight'] as const) {
      const parts = scores.components[pillar] as { share: number; points: number }[];
      expect(Math.round(parts.reduce((sum, part) => sum + part.points, 0)), pillar).toBe(scores[pillar].score);
      expect(parts.reduce((sum, part) => sum + part.share, 0), pillar).toBeCloseTo(1, 5);
    }
  });
  it('keeps the closed signal and part lists the producer draws from', () => {
    expect([...healthUsualSignalV1Schema.options]).toEqual([
      'overnight_hrv', 'resting_heart_rate', 'sleep_midpoint', 'daylight', 'movement', 'stress_heart_rate',
      'breathing_rate', 'spo2', 'wrist_temperature', 'awake_time', 'walking_heart_rate', 'steps', 'active_energy', 'vo2_max',
    ]);
    expect(healthPartKeysV1).toEqual({ recovery: ['sleep', 'hrv', 'resting_heart_rate'], form: ['from_the_night', 'sleep_midpoint', 'daylight', 'movement', 'stress'], weight: ['calendar', 'tasks', 'messages', 'physical_load'] });
  });

  describe('usual', () => {
    it('reads a band for each signal on its own statistic, including one that crosses midnight and a log-scale band that is not symmetric', () => {
      for (const band of scores.usual) expect(healthUsualV1Schema.safeParse(band).success, band.signal).toBe(true);
      expect(usualBand.centre - usualBand.low).not.toBeCloseTo(usualBand.high - usualBand.centre, 1);
      expect(midnightBand.low).toBeGreaterThan(midnightBand.high);
      expect(healthUsualV1Schema.safeParse({ ...midnightBand, low: 1000, centre: 1030, high: 1060 }).success).toBe(true);
      expect(healthUsualV1Schema.safeParse({ ...usualBand, state: 'provisional', own_days: 9, own_share: 0.4, days_until_personal: 5 }).success).toBe(true);
    });
    it('refuses a band that is out of order, mislabelled or not the statistic its signal uses', () => {
      rejected(healthUsualV1Schema, [
        { ...usualBand, low: 45 }, { ...usualBand, high: 40 }, { ...usualBand, centre: 60 },
        { ...usualBand, estimator: 'own_mean_sd' }, { ...scores.usual[4], estimator: 'shrunk_predictive' },
        { ...usualBand, method: null }, { ...usualBand, method: 'overnight_resting' }, { ...scores.usual[1], method: 'rmssd' }, { ...scores.usual[3], method: 'rmssd' },
        { ...usualBand, state: 'provisional' }, { ...usualBand, own_days: 9 }, { ...scores.usual[4], own_share: 0.5 },
        { ...usualBand, window_days: 60 }, { ...usualBand, days_until_personal: 3 }, { ...usualBand, days_until_personal: undefined }, { ...usualBand, state: 'provisional', own_days: 9, days_until_personal: 4 }, { ...usualBand, own_days: 31 }, { ...usualBand, own_share: 1.1 }, { ...usualBand, signal: 'sleep_score' },
        { ...usualBand, target: 44 }, { ...usualBand, low: Infinity }, { ...usualBand, low: null },
        { ...midnightBand, low: 1500 }, { ...midnightBand, high: -1 }, { ...midnightBand, centre: 600 }, { ...midnightBand, low: 700, centre: 650, high: 800 },
        'overnight_hrv', null,
      ]);
    });
    it('lists one band per signal and no more than the signals there are', () => {
      expect(healthUsualListV1Schema.safeParse([]).success).toBe(true);
      expect(healthUsualListV1Schema.safeParse(scores.usual).success).toBe(true);
      rejected(healthUsualListV1Schema, [[usualBand, usualBand], Array.from({ length: 15 }, () => usualBand)]);
    });
  });

  describe('parts', () => {
    const parts = (over: Record<string, unknown>) => ({ ...scores.components, ...over });
    it('reads each pillar\'s parts, and an unavailable part with its reason and nothing else', () => {
      expect(healthPartsV1Schema.safeParse(scores.components).success).toBe(true);
      expect(healthPartsV1Schema.safeParse({}).success).toBe(true);
      expect(healthPartsV1Schema.safeParse(history.days[0].components).success).toBe(true);
      expect(healthPartsV1Schema.safeParse(parts({ recovery: [sleepPart, { key: 'hrv', state: 'unavailable', reason: 'baseline_immature' }] })).success).toBe(true);
    });
    it('refuses a part under the wrong pillar, a repeat, a made-up direction or reason, and extra keys', () => {
      const unavailable = { key: 'hrv', state: 'unavailable', reason: 'no_reading' };
      rejected(healthPartsV1Schema, [
        parts({ recovery: [{ ...hrvPart, key: 'daylight' }] }), parts({ form: [{ ...hrvPart, key: 'hrv' }] }), parts({ weight: [{ ...hrvPart, key: 'stress' }] }),
        parts({ recovery: [sleepPart, sleepPart] }), parts({ recovery: [] }), parts({ form: Array.from({ length: 6 }, () => hrvPart) }),
        parts({ recovery: [{ ...hrvPart, direction: 'good' }] }), parts({ recovery: [{ ...hrvPart, direction: undefined }] }), parts({ recovery: [{ ...hrvPart, direction: 'higher' }] }),
        parts({ recovery: [{ ...unavailable, reason: 'unknown' }] }), parts({ recovery: [{ ...unavailable, score: 0 }] }), parts({ recovery: [{ key: 'hrv', state: 'unavailable' }] }),
        parts({ recovery: [{ ...hrvPart, target: 70 }] }), parts({ recovery: [{ ...hrvPart, need_minutes: 480 }] }),
        parts({ recovery: [{ ...hrvPart, score: 101 }] }), parts({ recovery: [{ ...hrvPart, share: 1.5 }] }), parts({ recovery: [{ ...hrvPart, points: -1 }] }), parts({ recovery: [{ ...hrvPart, score: NaN }] }),
        parts({ recovery: [{ ...hrvPart, signals: ['overnight_hrv', 'overnight_hrv', 'movement', 'daylight'] }] }), parts({ recovery: [{ ...hrvPart, signals: ['hrv'] }] }),
        parts({ recovery: [{ ...hrvPart, baseline: { state: 'personal', own_days: 5, own_share: 1 } }] }), parts({ recovery: [{ ...hrvPart, baseline: { state: 'learning', own_days: 5, own_share: 1 } }] }),
        parts({ sleep: [sleepPart] }), { recovery: 'sleep' }, null,
      ]);
    });
    it('carries the need on the sleep part: its minutes in the range the engine trusts, and how it was found', () => {
      rejected(healthPartsV1Schema, [
        parts({ recovery: [{ ...sleepPart, need_minutes: undefined }] }), parts({ recovery: [{ ...sleepPart, need_basis: undefined }] }),
        parts({ recovery: [{ ...sleepPart, need_minutes: HEALTH_SLEEP_NEED_MIN_MINUTES_V1 - 1 }] }), parts({ recovery: [{ ...sleepPart, need_minutes: HEALTH_SLEEP_NEED_MAX_MINUTES_V1 + 1 }] }),
        parts({ recovery: [{ ...sleepPart, need_minutes: 462.5 }] }), parts({ recovery: [{ ...sleepPart, need_basis: 'population' }] }),
      ]);
      for (const need_basis of ['owner_confirmed', 'own_average', 'blended_average']) expect(healthPartsV1Schema.safeParse(parts({ recovery: [{ ...sleepPart, need_basis }] })).success, need_basis).toBe(true);
    });
    it('is served on a score and on a history day, and nowhere else is a key added', () => {
      rejected(healthScoresV1Schema, [{ ...scores, components: { recovery: [] } }, { ...scores, usual: [{ ...usualBand, low: 99 }] }, { ...scores, components: null }, { ...scores, usual: null }]);
      rejected(healthScoresHistoryV1Schema, [{ ...history, days: [{ ...history.days[0], usual: scores.usual }] }, { ...history, days: [{ ...history.days[0], components: { recovery: [] } }] }]);
    });
  });
});

describe('health revision 13: one valid and one invalid input for each exported schema', async () => {
  const { scores } = (await import('./fixtures/health-scores-parts.v13.json')).default as unknown as { scores: Record<string, any> };
  const [sleepPart, hrvPart] = scores.components.recovery;
  const dayPart = scores.components.form[2];
  const cases: [string, { safeParse(input: unknown): { success: boolean } }, unknown, unknown][] = [
    ['healthUsualSignalV1Schema', healthUsualSignalV1Schema, 'spo2', 'sleep_score'],
    ['healthUsualMethodV1Schema', healthUsualMethodV1Schema, 'absolute', 'pnn50'],
    ['healthUsualV1Schema', healthUsualV1Schema, scores.usual[0], { ...scores.usual[0], low: 99 }],
    ['healthUsualListV1Schema', healthUsualListV1Schema, scores.usual, [scores.usual[0], scores.usual[0]]],
    ['healthPartDirectionV1Schema', healthPartDirectionV1Schema, 'below_usual', 'good'],
    ['healthPartBaselineV1Schema', healthPartBaselineV1Schema, { state: 'personal', own_days: 21, own_share: 0.9, days_until_personal: 0 }, { state: 'personal', own_days: 5, own_share: 0.9, days_until_personal: 9 }],
    ['healthPartUnavailableReasonV1Schema', healthPartUnavailableReasonV1Schema, 'baseline_immature', 'no_data'],
    ['healthSleepPartV1Schema', healthSleepPartV1Schema, sleepPart, { ...sleepPart, need_minutes: undefined }],
    ['healthRecoveryPartV1Schema', healthRecoveryPartV1Schema, hrvPart, { ...hrvPart, key: 'daylight' }],
    ['healthFormPartV1Schema', healthFormPartV1Schema, dayPart, { ...dayPart, key: 'hrv' }],
    ['healthWeightPartV1Schema', healthWeightPartV1Schema, scores.components.weight[0], { ...scores.components.weight[0], key: 'sleep' }],
    ['healthPartsV1Schema', healthPartsV1Schema, scores.components, { recovery: [hrvPart, hrvPart] }],
    ['healthGroupKeyV1Schema', healthGroupKeyV1Schema, 'circadian', 'rest'],
    ['healthPartGroupV1Schema', healthPartGroupV1Schema, scores.components.groups[0], { ...scores.components.groups[0], pillar: 'form' }],
  ];
  it.each(cases)('%s reads its valid input and refuses its invalid one', (_name, schema, valid, invalid) => {
    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse(invalid).success).toBe(false);
  });
});

describe('health revision 13: days left and grouped rows', async () => {
  const { scores, history } = (await import('./fixtures/health-scores-parts.v13.json')).default as unknown as { scores: Record<string, any>; history: Record<string, any> };
  const [resting, circadian] = scores.components.groups;
  const parts = (over: Record<string, unknown>) => ({ ...scores.components, ...over });
  it('serves the days left on every band and every part and group baseline, as fourteen less the own days and never below nothing', () => {
    for (const band of scores.usual) expect(band.days_until_personal, band.signal).toBe(Math.max(0, 14 - band.own_days));
    for (const pillar of ['recovery', 'form', 'weight']) for (const part of scores.components[pillar]) if (part.baseline) expect(part.baseline.days_until_personal).toBe(Math.max(0, 14 - part.baseline.own_days));
    expect(circadian.baseline.days_until_personal).toBe(5);
    rejected(healthPartBaselineV1Schema, [{ state: 'personal', own_days: 21, own_share: 1, days_until_personal: 1 }, { state: 'provisional', own_days: 9, own_share: 1, days_until_personal: 14 }, { state: 'provisional', own_days: 9, own_share: 1 }, { state: 'provisional', own_days: 9, own_share: 1, days_until_personal: -1 }]);
  });
  it('reads the fixture\'s groups, a group built of two named parts of its own pillar, and an unavailable group with its reason', () => {
    expect(healthPartsV1Schema.safeParse(scores.components).success).toBe(true);
    expect(healthPartsV1Schema.safeParse(history.days[0].components).success).toBe(true);
    expect(healthPartsV1Schema.safeParse(parts({ groups: [resting] })).success).toBe(true);
    expect(healthGroupKeysV1).toEqual({ resting_state: { pillar: 'recovery', parts: ['hrv', 'resting_heart_rate'] }, circadian: { pillar: 'form', parts: ['sleep_midpoint', 'daylight'] } });
  });
  it('refuses a group on the wrong pillar, over other parts, repeated, with a made-up key or direction, or with extra keys', () => {
    rejected(healthPartsV1Schema, [
      parts({ groups: [{ ...resting, pillar: 'form' }] }), parts({ groups: [{ ...resting, parts: ['hrv', 'daylight'] }] }), parts({ groups: [{ ...resting, parts: ['resting_heart_rate', 'hrv'] }] }),
      parts({ groups: [resting, resting] }), parts({ groups: [] }), parts({ groups: [resting, circadian, circadian] }), parts({ groups: [{ ...resting, key: 'stress_state' }] }),
      parts({ groups: [{ ...resting, direction: 'good' }] }), parts({ groups: [{ ...resting, target: 70 }] }), parts({ groups: [{ ...resting, score: 101 }] }),
      parts({ groups: [{ key: 'circadian', pillar: 'recovery', state: 'unavailable', reason: 'no_reading' }] }), parts({ groups: [{ key: 'circadian', pillar: 'form', state: 'unavailable', reason: 'no_data' }] }),
      parts({ groups: [{ key: 'circadian', pillar: 'form', state: 'unavailable', reason: 'no_reading', score: 0 }] }), parts({ groups: 'resting_state' }),
    ]);
  });
});

describe('health revision 14: the day load and the hourly stress curve', async () => {
  const { scores } = (await import('./fixtures/health-body-day.v14.json')).default as unknown as { scores: Record<string, any> };
  const load = scores.day_load, band = load.band, stress = scores.stress_curve;
  it('is health revision 14, after the parts revision', () => {
    expect(HEALTH_BODY_DAY_REVISION_V1).toBe(14);
    expect(HEALTH_BODY_DAY_REVISION_V1).toBeGreaterThan(HEALTH_PARTS_REVISION_V1);
  });
  it('reads the fixture, and the same body without the three keys', () => {
    expect(healthScoresV1Schema.safeParse(scores).success).toBe(true);
    expect(healthScoresResponseV1Schema.safeParse(scores).success).toBe(true);
    const { day_load: _l, stress_curve: _s, ...before } = scores;
    expect(healthScoresV1Schema.safeParse(before).success).toBe(true);
  });
  it('keeps the closed lists the producer draws from', () => {
    expect([...healthDayLoadMethodV1Schema.options]).toEqual(['hr_zones', 'hr_zones_observed_peak', 'effort', 'minutes']);
    expect([...healthStressBandV1Schema.options]).toEqual(['low', 'medium', 'high']);
    expect([...healthStressHourReasonV1Schema.options]).toEqual(['workout', 'moving', 'no_reading', 'baseline_immature']);
  });

  describe('day_load', () => {
    it('reads a load with a personal band, a provisional one with none, and an unobserved day with its reason', () => {
      expect(healthDayLoadV1Schema.safeParse(load).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ ...load, band: { state: 'provisional', own_days: 9, days_until_personal: 5 } }).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ ...load, method: 'hr_zones_observed_peak', approximate: true }).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ ...load, score: 0 }).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ state: 'unavailable', reason: 'no_readings' }).success).toBe(true);
      expect(healthDayLoadBandV1Schema.safeParse(band).success).toBe(true);
    });
    it('serves no direction of the score against the band, because today\'s score is the load so far', () => {
      rejected(healthDayLoadV1Schema, [{ ...load, direction: 'usual' }, { ...load, direction: null }, { ...load, direction: 'above_usual' }]);
      expect(healthDayLoadV1Schema.safeParse({ ...load, score: 5 }).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ ...load, score: 99 }).success).toBe(true);
    });
    it('refuses a load that is out of range, an unnamed method or version, a mislabelled approximation, and extra keys', () => {
      rejected(healthDayLoadV1Schema, [
        { ...load, score: 101 }, { ...load, score: -1 }, { ...load, score: NaN }, { ...load, score: null }, { ...load, method: 'passive' }, { ...load, method: null },
        { ...load, version: 'day-load.v1' }, { ...load, activation: 'accepted' }, { ...load, approximate: true }, { ...load, method: 'hr_zones_observed_peak' },
        { ...load, window_days: 30 }, { ...load, target: 70 }, { ...load, trimp: 310 }, { ...load, band: undefined },
        { state: 'unavailable', reason: 'baseline_immature' }, { state: 'unavailable', reason: 'no_readings', score: 0 }, { state: 'unavailable' }, 'day_load', null,
      ]);
    });
    it('has a band that is the owner\'s own from fourteen days, in order, with the days left counted for the client', () => {
      for (const bad of [
        { ...band, low: 50 }, { ...band, high: 40 }, { ...band, high: 101 }, { ...band, low: -1 }, { ...band, own_days: 13 }, { ...band, own_days: 29 }, { ...band, days_until_personal: 1 },
        { state: 'provisional', own_days: 14, days_until_personal: 0 }, { state: 'provisional', own_days: 9, days_until_personal: 4 }, { state: 'provisional', own_days: 9 },
        { state: 'provisional', low: 10, centre: 20, high: 30, own_days: 9, days_until_personal: 5 }, { ...band, estimator: 'own_mean_sd' }, { state: 'learning', own_days: 3, days_until_personal: 11 },
      ]) expect(healthDayLoadBandV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    });
  });

  describe('stress_curve', () => {
    const [first, second, third] = stress.hours;
    it('reads hours that hold a value with its band, and hours that hold none with their reason', () => {
      expect(healthStressCurveV1Schema.safeParse(stress).success).toBe(true);
      expect(healthStressCurveV1Schema.safeParse({ ...stress, hours: stress.hours.slice(2, 3) }).success).toBe(true);
      expect(stress.hours.some((hour: { value: number | null }) => hour.value === null)).toBe(true);
      expect([stressBandOf(70), stressBandOf(69.9), stressBandOf(30), stressBandOf(30.1), stressBandOf(0), stressBandOf(100)]).toEqual(['high', 'medium', 'low', 'medium', 'low', 'high']);
    });
    it('refuses a band that is not the value\'s, a value with a reason or a gap with a value, and an hour that says nothing', () => {
      const valued = stress.hours.find((hour: { value: number | null }) => hour.value !== null);
      rejected(healthStressCurveV1Schema, [
        { ...stress, hours: [{ ...valued, band: 'low' }] }, { ...stress, hours: [{ ...valued, band: null }] }, { ...stress, hours: [{ ...valued, reason: 'workout' }] },
        { ...stress, hours: [valued, { ...first, band: 'high' }] }, { ...stress, hours: [valued, { ...first, value: 0 }] }, { ...stress, hours: [valued, { ...first, reason: 'asleep' }] },
        { ...stress, hours: [valued, { ...first, reason: undefined }] }, { ...stress, hours: [{ ...valued, value: 100.5, band: 'high' }] }, { ...stress, hours: [{ ...valued, value: -1, band: 'low' }] },
        { ...stress, hours: [{ ...valued, value: NaN, band: 'medium' }] },
      ]);
    });
    it('refuses no hours, more than a day of them, hours out of order, none with a value, another version, and extra keys', () => {
      const valued = stress.hours.find((hour: { value: number | null }) => hour.value !== null);
      const day = Array.from({ length: 25 }, (_, i) => ({ ...valued, at: new Date(Date.parse('2026-11-02T00:00:00Z') + i * 3_600_000).toISOString() }));
      rejected(healthStressCurveV1Schema, [
        { ...stress, hours: [] }, { ...stress, hours: day }, { ...stress, hours: [third, second] }, { ...stress, hours: [second, second] }, { ...stress, hours: [first] },
        { ...stress, version: 'stress-curve.v1' }, { ...stress, version: undefined }, { ...stress, trend: 'rising' }, stress.hours, null,
      ]);
      expect(healthStressCurveV1Schema.safeParse({ ...stress, hours: day.slice(0, 24) }).success).toBe(true);
    });
    it('is served on a score and nowhere else is a key added', () => {
      rejected(healthScoresV1Schema, [
        { ...scores, day_load: { state: 'unavailable' } }, { ...scores, stress_curve: { ...stress, hours: [] } },
        { ...scores, stress_trend: 'rising' }, { ...scores, day_load: null }, { ...scores, form_curve: null }, { ...scores, stress_curve: null },
      ]);
      const { history } = (scores as { history?: unknown });
      expect(history).toBeUndefined();
    });
  });
});

describe('health revision 15: an hour\'s heart-rate bins and the day\'s load counting every observed minute', async () => {
  const fixture = (await import('./fixtures/health-passive-load.v15.json')).default as unknown as { sample: Record<string, any>; scores: Record<string, any>; v1_with_parts: Record<string, any> };
  const { sample, scores, v1_with_parts: v1 } = fixture;
  const load = scores.day_load;
  it('is health revision 15, after the day load\'s revision, and names the second load version', () => {
    expect(HEALTH_PASSIVE_LOAD_REVISION_V1).toBe(15);
    expect(HEALTH_PASSIVE_LOAD_REVISION_V1).toBeGreaterThan(HEALTH_BODY_DAY_REVISION_V1);
    expect(HEALTH_DAY_LOAD_V2_VERSION_V1).toBe('day-load.candidate.v2');
    expect([...healthDayLoadPassiveReasonV1Schema.options]).toEqual(['no_bins', 'sparse', 'no_zone_basis', 'zone_basis_low']);
  });

  describe('heart_rate_bins_window', () => {
    it('reads an hour\'s bins, one bin, and the top bin at 225, and checks each as its own change', () => {
      expect(healthSampleV1Schema.safeParse(sample).success).toBe(true);
      expect(healthSampleV1Schema.safeParse({ ...sample, value: 60, from_bpm: 225, outside_workouts: [60], in_workouts: [0] }).success).toBe(true);
      expect(healthSampleV1Schema.safeParse({ ...sample, value: 3600, from_bpm: 30, outside_workouts: [...Array(39).fill(0), 3600], in_workouts: Array(40).fill(0) }).success).toBe(true);
      expect(checkHealthChangeV1('sample', 0, sample)).toMatchObject({ ok: true });
      expect(healthSignalV1Schema.safeParse('heart_rate_bins_window').success).toBe(true);
    });
    it('refuses arrays of two lengths, seconds that do not add up to value, bins past 225, a start off the 5 bpm grid, no seconds, and extra keys', () => {
      rejected(healthSampleV1Schema, [
        { ...sample, in_workouts: sample.in_workouts.slice(1) }, { ...sample, value: 3599 }, { ...sample, value: 0, outside_workouts: [0], in_workouts: [0] },
        { ...sample, from_bpm: 72 }, { ...sample, from_bpm: 25 }, { ...sample, from_bpm: 230 }, { ...sample, from_bpm: 195 },
        { ...sample, value: 3600, outside_workouts: [...Array(40).fill(0), 3600], in_workouts: Array(41).fill(0) }, { ...sample, outside_workouts: [], in_workouts: [] },
        { ...sample, outside_workouts: sample.outside_workouts.map((s: number, i: number) => (i === 0 ? s + 0.5 : s)), value: 3600.5 },
        { ...sample, outside_workouts: [-600, 2400, ...sample.outside_workouts.slice(2)] }, { ...sample, bin_bpm: 10 }, { ...sample, unit: 'beats_per_minute' },
        { ...sample, value: 3601, outside_workouts: [601, 1200, 0, 0, 0, 0, 0, 0] }, { ...sample, beats: [72, 74] }, { ...sample, end_at: '2026-11-02T09:30:00.000Z' },
      ]);
    });
  });

  describe('day_load', () => {
    it('reads the fixture\'s v2 load, and a v1 load with parts that says why passive is missing', () => {
      expect(healthScoresV1Schema.safeParse(scores).success).toBe(true);
      expect(healthScoresResponseV1Schema.safeParse(scores).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse(load).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ ...load, score: 0, parts: { workouts: { share: 0 }, passive: { state: 'available', share: 0, observed_hours: 12 } } }).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse(v1).success).toBe(true);
      for (const reason of healthDayLoadPassiveReasonV1Schema.options) expect(healthDayLoadV1Schema.safeParse({ ...v1, parts: { ...v1.parts, passive: { state: 'unavailable', reason } } }).success).toBe(true);
      expect(healthDayLoadV1Schema.safeParse({ ...v1, parts: { ...v1.parts, workouts: { share: 0 } } }).success).toBe(true);
    });
    it('refuses a v2 load without parts or with a missing passive part, shares that do not add up, another method or no approximate label, a direction, and the stored v1 beside it', () => {
      const { parts, ...bare } = load;
      rejected(healthDayLoadV1Schema, [
        bare, { ...load, parts: { ...parts, passive: { state: 'unavailable', reason: 'sparse' } } },
        { ...load, parts: { workouts: { share: 0.5 }, passive: { ...parts.passive, share: 0.4 } } }, { ...load, parts: { ...parts, passive: { ...parts.passive, observed_hours: 11 } } },
        { ...load, parts: { ...parts, passive: { ...parts.passive, observed_hours: 26 } } }, { ...load, parts: { ...parts, passive: { ...parts.passive, share: 1.2 } } },
        { ...load, method: 'hr_zones', approximate: false }, { ...load, approximate: false }, { ...load, direction: 'above_usual' }, { ...load, v1 }, { ...load, version: 'day-load.candidate.v3' },
        { ...load, parts: { ...parts, trimp: 194 } }, { ...load, parts: { ...parts, workouts: { share: 0, load: 0 } } },
      ]);
    });
    it('refuses a v1 load whose parts claim a passive share, a split workouts share, or an unnamed reason', () => {
      rejected(healthDayLoadV1Schema, [
        { ...v1, parts: { workouts: { share: 0.7 }, passive: { state: 'available', share: 0.3, observed_hours: 20 } } }, { ...v1, parts: { ...v1.parts, workouts: { share: 0.5 } } },
        { ...v1, parts: { ...v1.parts, passive: { state: 'unavailable', reason: 'watch_off' } } }, { ...v1, parts: { ...v1.parts, passive: { state: 'unavailable' } } }, { ...v1, parts: null },
      ]);
    });
  });
});

// Health revision 19: Waldo's own watch app measures beat intervals overnight and the phone sends one night's RMSSD from them.
// Its origin is read_api wear_sensor with Waldo's package; overnight, that origin rides an RMSSD reading only.
describe('health revision 19: the night\'s RMSSD from Waldo\'s watch app', () => {
  const wear = { read_api: 'wear_sensor', source_bundle_id: null, source_package_name: HEALTH_WEAR_PACKAGE_V1, source_version: null, source_revision: null, device_ref: null, recording_method: 'automatic' };
  const night = { ...common, sample_id: 'overnight_hrv:wear:rmssd:2026-10-10', start_at: '2026-10-09T23:10:00+05:30', end_at: '2026-10-10T06:40:00+05:30', origin: wear };
  const rmssd = { ...night, signal: 'overnight_hrv', unit: 'milliseconds', method: 'rmssd', value: 41.25 };

  it('is health revision 19, for Waldo\'s own package', () => {
    expect(HEALTH_WEAR_SENSOR_REVISION_V1).toBe(19);
    expect(HEALTH_WEAR_PACKAGE_V1).toBe('com.heywaldo.app');
  });
  it('takes the night\'s RMSSD in a Health Connect batch, as one change of a revision-3 upload', () => {
    expect(healthIngestV1Schema.safeParse({ ...batch, source: 'health_connect', samples: [rmssd] }).success).toBe(true);
    expect(checkHealthChangeV1('sample', 0, rmssd)).toMatchObject({ ok: true });
  });
  it('refuses the watch origin on an overnight reading that is not RMSSD, from another package, and an unknown read API', () => {
    const hourly = { ...hour, sample_id: 'wear:hrv:1', origin: wear };
    rejected(healthSampleV1Schema, [
      { ...rmssd, method: 'sdnn' },
      { ...rmssd, origin: { ...wear, source_package_name: 'com.example.ringapp' } },
      { ...rmssd, origin: { ...wear, source_package_name: null } },
      { ...rmssd, origin: { ...wear, read_api: 'wear' } },
      { ...hourly, signal: 'hrv_window', unit: 'milliseconds', method: 'rmssd', value: 40 },
      // Time asleep from the watch is revision 23's; a night's efficiency still never comes from it.
      { ...night, signal: 'sleep_efficiency', unit: 'ratio', value: 0.9 },
    ]);
    expect(checkHealthChangeV1('sample', 2, { ...rmssd, method: 'sdnn' })).toMatchObject({ ok: false, rejection: { index: 2, signal: 'overnight_hrv', reason: 'invalid_sample' } });
  });
  it('leaves Waldo\'s package valid under any other read API, which no backend marks as the watch\'s', () => {
    expect(healthSampleV1Schema.safeParse({ ...rmssd, origin: { ...wear, read_api: 'health_connect' } }).success).toBe(true);
  });
});

// Health revision 21: the watch app's all-day readings, in the same Health Connect batch under the same origin. Each is a kind
// the contract already has, in its existing shape; the watch's hour has its own sample id beside the phone's.
describe('health revision 21: the watch app\'s all-day readings', () => {
  const wear = { read_api: 'wear_sensor', source_bundle_id: null, source_package_name: HEALTH_WEAR_PACKAGE_V1, source_version: null, source_revision: null, device_ref: null, recording_method: 'automatic' };
  const watchHour = { ...hour, revision: 1_791_000_000, origin: wear };
  const heart = { ...watchHour, sample_id: 'heart_rate_window:wear:2026-10-10T06', signal: 'heart_rate_window', unit: 'beats_per_minute', value: 64, min: 52, max: 97, n_samples: 58 };
  const steps = { ...watchHour, sample_id: 'steps_window:wear:2026-10-10T06', signal: 'steps_window', unit: 'count', value: 812 };
  const spo2 = { ...common, sample_id: 'spo2:wear:2026-10-10T03:12', start_at: '2026-10-10T03:12:00+05:30', end_at: '2026-10-10T03:12:00+05:30', origin: wear, signal: 'spo2', unit: 'percent', value: 96 };
  const resting = { ...common, sample_id: 'resting_heart_rate:wear:2026-10-10', start_at: '2026-10-09T23:10:00+05:30', end_at: '2026-10-10T06:40:00+05:30', origin: wear, signal: 'resting_heart_rate', unit: 'beats_per_minute', method: 'overnight_resting', value: 51 };

  it('is health revision 21, above every open health revision', () => expect(HEALTH_WEAR_ALL_DAY_REVISION_V1).toBe(21));
  it('takes an hour of heart rate and of steps, a blood-oxygen reading and a resting rate, beside the phone\'s own hour', () => {
    const phoneHour = { ...hour, sample_id: 'hc:heart_rate_window:2026-10-10T06', signal: 'heart_rate_window', unit: 'beats_per_minute', value: 66, min: 55, max: 94, n_samples: 60 };
    expect(healthIngestV1Schema.safeParse({ ...batch, source: 'health_connect', samples: [heart, steps, spo2, resting, phoneHour] }).success).toBe(true);
    [heart, steps, spo2, resting].forEach((sample, i) => expect(checkHealthChangeV1('sample', i, sample)).toMatchObject({ ok: true }));
    expect(healthSampleV1Schema.safeParse({ ...resting, method: undefined }).success).toBe(true);
  });
  it('keeps each kind\'s own rules: an hour is a whole local hour, and its mean lies inside its range', () => {
    rejected(healthSampleV1Schema, [
      { ...heart, end_at: '2026-10-10T06:30:00+05:30' },
      { ...heart, min: 70 },
      { ...steps, start_at: '2026-10-10T06:15:00+05:30', end_at: '2026-10-10T07:15:00+05:30' },
      { ...spo2, value: 40 },
    ]);
  });
  it('refuses the watch origin on every other kind, and on the all-day kinds from another package', () => {
    const others = [
      { ...watchHour, sample_id: 'active_energy_window:wear:1', signal: 'active_energy_window', unit: 'kilocalories', value: 80 },
      { ...watchHour, sample_id: 'hrv_window:wear:1', signal: 'hrv_window', unit: 'milliseconds', method: 'rmssd', value: 40 },
      { ...watchHour, sample_id: 'stand_hour:wear:1', signal: 'stand_hour', unit: 'count', value: 1 },
      { ...spo2, signal: 'respiratory_rate', unit: 'breaths_per_minute', value: 14 },
    ];
    others.forEach(sample => expect(healthSampleV1Schema.safeParse({ ...sample, origin: undefined }).success, sample.signal).toBe(true));
    rejected(healthSampleV1Schema, [
      ...others,
      { ...heart, origin: { ...wear, source_package_name: 'com.example.ringapp' } },
      { ...steps, origin: { ...wear, source_package_name: null } },
      { ...spo2, origin: { ...wear, source_package_name: 'com.sec.android.app.shealth' } },
    ]);
    expect(checkHealthChangeV1('sample', 1, { ...heart, origin: { ...wear, source_package_name: 'com.example.ringapp' } })).toMatchObject({ ok: false, rejection: { index: 1, signal: 'heart_rate_window', reason: 'invalid_sample' } });
  });
});

// Health revision 23: the night the watch saw asleep, from Health Services' asleep and awake states. Time asleep (reducer v1,
// no stages) and the midpoint, under the waking day's own sleep ids, so a staged night from the phone's store replaces it.
describe('health revision 23: the night Waldo\'s watch saw asleep', () => {
  const wear = { read_api: 'wear_sensor', source_bundle_id: null, source_package_name: HEALTH_WEAR_PACKAGE_V1, source_version: null, source_revision: null, device_ref: null, recording_method: 'automatic' };
  const night = { ...common, day: '2026-10-10', start_at: '2026-10-10T01:59:00+05:30', end_at: '2026-10-10T09:37:00+05:30', origin: wear };
  const context = { source_ref: 'wear_sensor:com.heywaldo.app', session_ref: 'night.2026-10-10', waking_day: '2026-10-10', reducer_version: 'asleep-interval-union.v1', contributor_ids: ['wear-asleep-1'],
    intervals: [{ contributor_id: 'wear-asleep-1', start_at: '2026-10-10T01:59:00+05:30', end_at: '2026-10-10T09:37:00+05:30', kind: 'asleep' }] };
  const asleep = { ...night, sample_id: 'sleep_duration:health_connect:2026-10-10', signal: 'sleep_duration', unit: 'minutes', method: 'asleep_duration', value: 458, sleep_context: context };
  const midpoint = { ...night, sample_id: 'sleep_midpoint:health_connect:2026-10-10', signal: 'sleep_midpoint', unit: 'local_minute', method: 'sleep_midpoint', value: 348 };

  it('is health revision 23, above every open health revision', () => expect(HEALTH_WEAR_SLEEP_REVISION_V1).toBe(23));
  it('takes the night\'s time asleep and its midpoint, with or without the intervals', () => {
    expect(healthIngestV1Schema.safeParse({ ...batch, source: 'health_connect', samples: [asleep, midpoint] }).success).toBe(true);
    [asleep, midpoint].forEach((sample, i) => expect(checkHealthChangeV1('sample', i, sample)).toMatchObject({ ok: true }));
    expect(healthSampleV1Schema.safeParse({ ...asleep, sleep_context: undefined }).success).toBe(true);
  });
  it('refuses stages, a staged context, efficiency and another method from the watch, and the night from another package', () => {
    const stages = { light: 300, deep: 80, rem: 78, unspecified: 0, awake: 10 };
    rejected(healthSampleV1Schema, [
      { ...asleep, stages },
      { ...asleep, method: 'in_bed_duration' },
      { ...night, sample_id: 'sleep_efficiency:health_connect:2026-10-10', signal: 'sleep_efficiency', unit: 'ratio', value: 0.9 },
      { ...asleep, origin: { ...wear, source_package_name: 'com.sec.android.app.shealth' } },
      { ...midpoint, origin: { ...wear, source_package_name: null } },
    ]);
  });
});

describe('health revision 24: a provider\'s own measures, naps, skin temperature and stage totals', () => {
  // Synthetic values only. A provider record is placed on the day the provider's own offset gives it.
  const at = { revision: 1_764_200_000, day: '2026-11-26', start_at: '2026-11-25T23:10:00+05:30', end_at: '2026-11-26T07:05:00+05:30', utc_offset_minutes: 330 };
  const recovery = { ...at, sample_id: 'whoop:sleep-1:provider_recovery', signal: 'provider_recovery', unit: 'percent', method: 'whoop', value: 61, calibrating: false };
  const strain = { ...at, sample_id: 'whoop:cycle:9:provider_day_strain', signal: 'provider_day_strain', unit: 'strain', method: 'whoop', value: 12.4, open: false, energy_kcal: 2_310.5, avg_hr_bpm: 71, max_hr_bpm: 168, step_count: 8_234 };
  const need = { ...at, sample_id: 'whoop:sleep-1:provider_sleep_need', signal: 'provider_sleep_need', unit: 'minutes', method: 'whoop', value: 505, baseline_minutes: 460, debt_minutes: 40, strain_minutes: 25, nap_minutes: -20 };
  const performance = { ...at, sample_id: 'whoop:sleep-1:provider_sleep_performance', signal: 'provider_sleep_performance', unit: 'percent', method: 'whoop', value: 83 };
  const consistency = { ...performance, sample_id: 'whoop:sleep-1:provider_sleep_consistency', signal: 'provider_sleep_consistency', value: 71 };
  const nap = { ...at, sample_id: 'whoop:nap-1:nap', signal: 'nap', unit: 'minutes', method: 'asleep_duration', value: 24 };
  const skin = { ...at, sample_id: 'whoop:sleep-1:skin_temperature', signal: 'skin_temperature', unit: 'celsius', method: 'absolute', value: 33.6 };
  const height = { ...at, sample_id: 'whoop:body:height', signal: 'height', unit: 'metres', value: 1.78 };
  const maxHr = { ...at, sample_id: 'whoop:body:max_heart_rate', signal: 'max_heart_rate', unit: 'beats_per_minute', method: 'provider_estimate', value: 191 };
  const totals = { method: 'provider_totals', light: 210, deep: 95, rem: 110, awake: 40, no_data: 0, in_bed: 475, sleep_cycles: 5, disturbances: 12 };
  const asleep = { ...at, sample_id: 'whoop:sleep-1:sleep_duration', signal: 'sleep_duration', unit: 'minutes', method: 'asleep_duration', value: 415, stage_totals: totals };
  const workout = { ...at, sample_id: 'whoop:w-1:workout', signal: 'workout', unit: 'minutes', activity: 'running', value: 45, start_at: '2026-11-26T18:00:00+05:30', end_at: '2026-11-26T18:45:00+05:30',
    avg_hr_bpm: 148, max_hr_bpm: 181, hr_zones: { basis: 'provider', lower_bounds_bpm: null, seconds: [300, 600, 900, 600, 300] }, strain: { value: 11.2, method: 'whoop' }, percent_recorded: 98.5, elevation_change_m: -12 };
  const valid = { recovery, strain, need, performance, consistency, nap, skin, height, maxHr, asleep, workout };
  it('is health revision 24, the newest, and names the five provider scores', () => {
    expect(HEALTH_PROVIDER_SCORES_REVISION_V1).toBe(24);
    expect(HEALTH_PROVIDER_SCORES_REVISION_V1).toBeGreaterThan(HEALTH_MORE_KINDS_REVISION_V1);
    expect(HEALTH_CONTRACT_REVISION_V1).toBe(HEALTH_PROVIDER_SCORES_REVISION_V1);
    expect([...HEALTH_PROVIDER_SCORE_SIGNALS_V1]).toEqual(['provider_recovery', 'provider_day_strain', 'provider_sleep_need', 'provider_sleep_performance', 'provider_sleep_consistency']);
    for (const signal of [...HEALTH_PROVIDER_SIGNALS_V1, 'height']) expect(healthSignalV1Schema.safeParse(signal).success, signal).toBe(true);
  });
  it.each(Object.entries(valid))('takes a valid %s', (_name, sample) => {
    expect(healthSampleV1Schema.safeParse(sample).success).toBe(true);
    expect(checkHealthChangeV1('sample', 0, sample)).toMatchObject({ ok: true });
  });
  it('takes an open cycle, a cycle with no steps, an unscored nap by its span, and a need with no debt', () => {
    const { step_count: _steps, ...noSteps } = strain;
    for (const sample of [{ ...strain, open: true }, noSteps, { ...nap, method: 'span', value: 31 }, { ...need, value: 465, debt_minutes: 0, nap_minutes: 0, strain_minutes: 5 }]) {
      expect(healthSampleV1Schema.safeParse(sample).success, JSON.stringify(sample)).toBe(true);
    }
  });
  it('refuses a provider score without its provider label, out of scale, or without its flag', () => {
    const { calibrating: _c, ...unflagged } = recovery;
    const { open: _o, ...openless } = strain;
    rejected(healthSampleV1Schema, [
      { ...recovery, method: 'oura' }, { ...recovery, method: undefined }, { ...recovery, value: 101 }, { ...recovery, value: -1 }, unflagged, { ...recovery, calibrating: 'no' },
      { ...strain, value: 21.5 }, openless, { ...strain, avg_hr_bpm: 170 }, { ...strain, step_count: 1.5 }, { ...strain, unit: 'score' },
      { ...need, value: 600 }, { ...need, nap_minutes: 10, value: 535 }, { ...need, baseline_minutes: -1, value: 44 },
      { ...performance, value: 100.5 }, { ...consistency, method: 'waldo' }, { ...performance, recovery: 61 },
    ]);
  });
  it('refuses a nap, skin temperature or maximum heart rate on the wrong scale or method', () => {
    rejected(healthSampleV1Schema, [
      { ...nap, method: 'time_in_bed' }, { ...nap, value: 1_441 }, { ...skin, method: 'baseline_delta' }, { ...skin, value: 92 }, { ...skin, value: 0.4 },
      { ...height, value: 178 }, { ...maxHr, value: 300 }, { ...maxHr, method: 'measured' },
    ]);
  });
  it('takes stage totals on time asleep only, adding up to it, never beside interval stages, and fitting the time in bed', () => {
    expect(healthSleepStageTotalsV1Schema.safeParse(totals).success).toBe(true);
    rejected(healthSleepStageTotalsV1Schema, [{ ...totals, method: 'intervals' }, { ...totals, in_bed: 300 }, { ...totals, sleep_cycles: 2.5 }, { ...totals, disturbances: -1 }, { ...totals, rem: 1_441 }]);
    rejected(healthSampleV1Schema, [
      { ...asleep, value: 380 }, { ...asleep, method: 'time_in_bed' },
      { ...asleep, stages: { light: 210, deep: 95, rem: 110, unspecified: 0, awake: 40 } },
    ]);
  });
  it('refuses a workout strain off the scale or without its provider, a recorded share over 100, and an impossible altitude change', () => {
    rejected(healthSampleV1Schema, [
      { ...workout, strain: { value: 22, method: 'whoop' } }, { ...workout, strain: { value: 11 } }, { ...workout, strain: 11.2 },
      { ...workout, percent_recorded: 100.1 }, { ...workout, elevation_change_m: 30_000 },
    ]);
  });
  it('lets a deletion name each new kind', () => {
    for (const signal of HEALTH_PROVIDER_SIGNALS_V1) {
      expect(healthIngestV1Schema.safeParse({ ...batch, source: 'whoop', samples: [], deletions: [{ sample_id: `whoop:x:${signal}`, signal, revision: 2 }] }).success, signal).toBe(true);
    }
  });
});
