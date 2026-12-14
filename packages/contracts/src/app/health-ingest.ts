import { z } from 'zod';

// Health ingest and scores, app.v1. Additive and self-contained: it imports only zod so the app can
// pin it verbatim. Owner identity is never in a request; the authenticated serving adapter derives it.
// Readings are window summaries and point records. Beat-to-beat series and the 24 h heart-rate stream
// stay on the phone. The backend computes the official scores from stored readings; a phone may show
// a provisional score but never uploads one as canonical.
// Consent copy 1 named daily aggregates. Copy 2 names intraday window summaries and is the device sources' copy.
export const HEALTH_CONSENT_VERSION_V1 = 2;
export const HEALTH_INGEST_MAX_REQUEST_BYTES_V1 = 98_304;
export const HEALTH_INGEST_MAX_CHANGES_V1 = 128;
export const HEALTH_RAW_RETENTION_DAYS_V1 = 90;
export const HEALTH_AGGREGATE_RETENTION_MONTHS_V1 = 24;

// Device sources arrive from the app's uploads. A provider source is a cloud API Waldo syncs for the owner, so it never
// arrives through the app's ingest route; its consent rows and requests are health contract revision 2, and an older build
// never sees them (it parses the consent list strictly).
export const HEALTH_PROVIDER_SOURCES_V1 = ['whoop'] as const;
export const HEALTH_PROVIDER_REVISION_V1 = 2;
// Health revision 16: 'app' is the owner's own word in the app (the feel tap), with no device or provider behind it. It takes
// the same two grants on the one consent screen (the one-tap "Turn everything on" sends them with the rest), on its own copy,
// and it never arrives through ingest. A build below revision 16 is shown none of its rows.
export const HEALTH_SELF_REPORT_SOURCE_V1 = 'app';
export const HEALTH_SELF_REPORT_REVISION_V1 = 16;
export const HEALTH_SELF_REPORT_CONSENT_VERSION_V1 = 5;
export const healthSourceV1Schema = z.enum(['apple', 'samsung', 'health_connect', ...HEALTH_PROVIDER_SOURCES_V1, HEALTH_SELF_REPORT_SOURCE_V1]);
export const isHealthProviderSourceV1 = (source: string): boolean => (HEALTH_PROVIDER_SOURCES_V1 as readonly string[]).includes(source);
// Whether readings may arrive from the app's uploads under this source's name: only the phone's own collectors.
export const isHealthUploadSourceV1 = (source: string): boolean => source !== HEALTH_SELF_REPORT_SOURCE_V1 && !isHealthProviderSourceV1(source);
// A cloud provider has its own consent notice, so its grants carry their own copy version. Copy 4 is WHOOP's: Waldo stores
// the owner's WHOOP data, an AI model provider (a third party the owner opts into with the model-processing grant) processes
// it to plan the owner's day, and the notice says in words that these two yeses are the owner's express authorization that
// WHOOP's API terms require. By owner ruling, the owner's own consent when connecting is that authorization.
// A new grant carries the current version of its source's copy, never another's, so a stored grant shows which notice it
// rested on. A stored grant keeps the version it was written on, so reading one back accepts every version its source has
// had (WHOOP's grants were written on copies 2 and 3 before). The app owns the wording; a changed notice takes the next number.
// Copy 6 (health revision 24) says what Waldo does with WHOOP data today: every kind WHOOP's API gives is stored, WHOOP's own
// scores (recovery, strain, sleep performance, consistency and need) beside the readings; the readings themselves, not zones,
// reach the AI models; and the owner's whole WHOOP history is read and kept under this one yes, with no long-history step. A
// build still showing copy 4 keeps granting on copy 4, and the grant is stored on the copy it named; WHOOP's own scores and its
// whole history are kept only under a storage grant on copy 6 or later (HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1), so a copy-4
// owner gets the readings alone, for 90 days unless they granted long history.
// WHOOP's copy skips 5 so its number never reads as another source's copy 5.
// Copy 7 (health revision 25) is copy 6 asked as one yes: tapping Connect WHOOP agrees to storing the data and to the AI models
// using it, on one notice, and POST /app/v1/health/consents/both records both grants from that one tap (owner ruling, 14
// December 2026: no separate switches per purpose). What Waldo stores, reads and sends is copy 6's, so copy 7 keeps WHOOP's
// scores and whole history. A build at revision 24 still grants on 6, one purpose at a time.
export const HEALTH_PROVIDER_CONSENT_VERSION_V1 = 7;
export const HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1 = 6;
export const HEALTH_ONE_YES_REVISION_V1 = 25;
type HealthSourceV1 = z.infer<typeof healthSourceV1Schema>;
// current: the copy a build should show now. granting: the copies a new grant may name. had: every copy a stored grant may carry.
const CONSENT_COPY_V1: Readonly<Record<HealthSourceV1, Readonly<{ current: number; granting: readonly number[]; had: readonly number[] }>>> = {
  apple: { current: HEALTH_CONSENT_VERSION_V1, granting: [HEALTH_CONSENT_VERSION_V1], had: [HEALTH_CONSENT_VERSION_V1] },
  samsung: { current: HEALTH_CONSENT_VERSION_V1, granting: [HEALTH_CONSENT_VERSION_V1], had: [HEALTH_CONSENT_VERSION_V1] },
  health_connect: { current: HEALTH_CONSENT_VERSION_V1, granting: [HEALTH_CONSENT_VERSION_V1], had: [HEALTH_CONSENT_VERSION_V1] },
  whoop: { current: HEALTH_PROVIDER_CONSENT_VERSION_V1, granting: [4, 6, HEALTH_PROVIDER_CONSENT_VERSION_V1], had: [HEALTH_CONSENT_VERSION_V1, 3, 4, 6, HEALTH_PROVIDER_CONSENT_VERSION_V1] },
  app: { current: HEALTH_SELF_REPORT_CONSENT_VERSION_V1, granting: [HEALTH_SELF_REPORT_CONSENT_VERSION_V1], had: [HEALTH_SELF_REPORT_CONSENT_VERSION_V1] },
};
export const healthConsentVersionV1 = (source: HealthSourceV1): number => CONSENT_COPY_V1[source].current;
const currentCopyOfItsSource = (row: { source: HealthSourceV1; version: number }) => CONSENT_COPY_V1[row.source].granting.includes(row.version);
const copyItsSourceHad = (row: { source: HealthSourceV1; version: number }) => CONSENT_COPY_V1[row.source].had.includes(row.version);
// Purposes are separate grants, requested together on one consent screen: storage_compute (store and compute the
// owner's health data and show the owner their scores) and model_processing (let Waldo use it when it talks to the
// owner). Model use needs both, so granting model_processing without a live storage grant is consent_required, and an
// owner who grants only storage gets consent_required for model use. Withdrawing model_processing stops model use only
// and deletes nothing. Withdrawing storage_compute withdraws both for the source and purges its data. Re-granting
// storage never restores model use.
// A provider source adds no purpose. Its express authorization to store the data and use it with AI is these same two
// grants for that source, recorded against copy that says so; a connection needs both.
export const healthPurposeV1Schema = z.enum(['storage_compute', 'model_processing']);
export const healthRequestIdV1Schema = z.string().regex(/^[A-Za-z0-9_-]{8,96}$/);
export const healthDayV1Schema = z.iso.date();
export const healthInstantV1Schema = z.iso.datetime({ offset: true });
// Structural only. The serving adapter also checks the name against the platform's zone database.
export const healthTimezoneV1Schema = z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/);
const epochV1 = z.int().nonnegative();
const sampleIdV1 = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const anchorV1 = z.string().min(1).max(2048);

export const healthConsentGrantV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  purpose: healthPurposeV1Schema,
  version: z.int().positive(),
  expected_epoch: epochV1,
  age_attested_18_plus: z.literal(true),
}).refine(currentCopyOfItsSource, { message: 'a new grant names a copy version its source is granting on', path: ['version'] });
// The one yes: both purposes for one source, on a copy that asks them as one (today only WHOOP's copy 7). Storage is granted
// first, then model use; a purpose already granted is left as it is, so a retry after a dropped answer finishes the pair.
const ONE_YES_COPY_V1: Readonly<Partial<Record<HealthSourceV1, number>>> = { whoop: HEALTH_PROVIDER_CONSENT_VERSION_V1 };
export const healthConsentBothV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  version: z.int().positive(),
  age_attested_18_plus: z.literal(true),
}).refine(body => ONE_YES_COPY_V1[body.source] === body.version, { message: 'one yes is asked only on its source\'s one-yes copy', path: ['version'] });
export const healthConsentWithdrawV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  purpose: healthPurposeV1Schema,
  expected_epoch: epochV1,
});
export const healthConsentStateV1Schema = z.strictObject({
  consent_class: z.literal('health_processing'),
  source: healthSourceV1Schema,
  purpose: healthPurposeV1Schema,
  version: z.int().positive(),
  status: z.enum(['granted', 'withdrawn', 'not_granted']),
  epoch: epochV1,
  granted_at: healthInstantV1Schema.nullable(),
  withdrawn_at: healthInstantV1Schema.nullable(),
  deletion_state: z.enum(['not_required', 'completed']),
}).refine(copyItsSourceHad, { message: 'a stored grant carries a copy version its source has had', path: ['version'] });
export const healthConsentListV1Schema = z.strictObject({ consents: z.array(healthConsentStateV1Schema).max(12) });
// What a client at an older health revision may be shown: no row of a source it cannot parse (providers below 2, app below 16),
// and no WHOOP grant on a copy it does not pin (below 24 it knows WHOOP's copies 2, 3 and 4; below 25, also 6).
const whoopCopyAbove = (row: { source: string }, copy: number): boolean => row.source === 'whoop' && typeof (row as { version?: unknown }).version === 'number' && (row as unknown as { version: number }).version > copy;
export const healthConsentListAtRevisionV1 = <Row extends { source: string }>(consents: readonly Row[], revision: number): Row[] =>
  consents.filter(row => (revision >= HEALTH_PROVIDER_REVISION_V1 || !isHealthProviderSourceV1(row.source)) && (revision >= HEALTH_SELF_REPORT_REVISION_V1 || row.source !== HEALTH_SELF_REPORT_SOURCE_V1)
    && (revision >= HEALTH_PROVIDER_SCORES_REVISION_V1 || !whoopCopyAbove(row, 4)) && (revision >= HEALTH_ONE_YES_REVISION_V1 || !whoopCopyAbove(row, 6)));
export const healthConsentChangeV1Schema = z.strictObject({ consent: healthConsentStateV1Schema, replayed: z.boolean(), deletion_routed: z.boolean() });
// Both grants as they stand after the one yes, storage first.
export const healthConsentBothResultV1Schema = z.strictObject({ consents: z.tuple([healthConsentStateV1Schema, healthConsentStateV1Schema]) });

// The permission API is not the physiological producer: keep the observed read origin and
// recording method without inferring a vendor.
export const healthSampleOriginV1Schema = z.strictObject({
  read_api: z.enum(['healthkit', 'health_connect', 'samsung_health', 'provider_api', 'manual', 'wear_sensor']),
  source_bundle_id: z.string().min(1).max(200).nullable(),
  source_package_name: z.string().min(1).max(200).nullable(),
  source_version: z.string().min(1).max(128).nullable(),
  source_revision: z.string().min(1).max(128).nullable(),
  device_ref: z.string().regex(/^(?:sha256:|hmac-sha256:)?[0-9a-f]{64}$/).nullable(),
  // One representation: the phone maps the platform's own encoding onto this enum.
  recording_method: z.enum(['automatic', 'active', 'manual', 'unknown']),
  manufacturer: z.string().min(1).max(128).nullable().optional(),
  product_type: z.string().min(1).max(128).nullable().optional(),
  client_record_version: z.int().nonnegative().nullable().optional(),
  sync_version: z.int().nonnegative().nullable().optional(),
});
// Sleep context names the intervals a night's readings were reduced from. Reducer v1 knows asleep and in-bed time only.
// Reducer v2 also carries the Watch's waking time in the night and, on asleep time, the stage: Apple core sleep and Health
// Connect LIGHT are `light`; an asleep interval with no stage is unspecified. A v1 context carries neither, so its meaning
// is unchanged.
const sleepIntervalAt = { contributor_id: sampleIdV1, start_at: healthInstantV1Schema, end_at: healthInstantV1Schema };
const inOrder = (interval: { start_at: string; end_at: string }) => Date.parse(interval.start_at) < Date.parse(interval.end_at);
const sleepContextAt = { source_ref: z.string().min(1).max(200), session_ref: sampleIdV1, waking_day: healthDayV1Schema, contributor_ids: z.array(sampleIdV1).max(128) };
export const healthSleepStageV1Schema = z.enum(['light', 'deep', 'rem']);
const sleepContextV2Schema = z.strictObject({
  ...sleepContextAt,
  reducer_version: z.literal('asleep-interval-union.v2'),
  intervals: z.array(z.strictObject({ ...sleepIntervalAt, kind: z.enum(['asleep', 'in_bed', 'awake']), stage: healthSleepStageV1Schema.optional() })
    .refine(inOrder, 'invalid sleep interval').refine(interval => interval.stage === undefined || interval.kind === 'asleep', 'only asleep time has a stage')).max(128),
});
type SleepContextV2 = z.infer<typeof sleepContextV2Schema>;
type Spans = [number, number][];
const union = (spans: Spans): Spans => {
  const merged: Spans = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end); else merged.push([start, end]);
  }
  return merged;
};
const spanMs = (spans: Spans): number => spans.reduce((total, [start, end]) => total + end - start, 0);
const sharedMs = (a: Spans, b: Spans): number => a.reduce((total, [s1, e1]) => total + b.reduce((inner, [s2, e2]) => inner + Math.max(0, Math.min(e1, e2) - Math.max(s1, s2)), 0), 0);
export type HealthSleepStagesV1 = Readonly<{ light: number; deep: number; rem: number; unspecified: number; awake: number }>;
// Minutes per kind and stage of a v2 night. Asleep is the union of asleep intervals, as in v1, and each stage the union of
// its own. Awake is waking time inside the night: awake intervals clipped to the first asleep start and the last asleep end,
// less any asleep time under them. Two differently staged intervals that overlap have no single reading, so the night has
// none (null). The phone and the backend run this one function, so their totals cannot drift.
export const reduceSleepContextV2 = (context: SleepContextV2): (HealthSleepStagesV1 & { asleep: number }) | null => {
  const of = (kind: string, stage?: string): Spans => union(context.intervals.filter(i => i.kind === kind && i.stage === stage).map(i => [Date.parse(i.start_at), Date.parse(i.end_at)]));
  const staged = { light: of('asleep', 'light'), deep: of('asleep', 'deep'), rem: of('asleep', 'rem'), unspecified: of('asleep') };
  const kinds = Object.values(staged);
  if (kinds.some((a, i) => kinds.slice(i + 1).some(b => sharedMs(a, b) > 0))) return null;
  const asleep = union(kinds.flat());
  const night = asleep.length ? [asleep[0]![0], asleep[asleep.length - 1]![1]] as const : null;
  const awake = night ? union(context.intervals.filter(i => i.kind === 'awake').flatMap((i): Spans => {
    const start = Math.max(Date.parse(i.start_at), night[0]), end = Math.min(Date.parse(i.end_at), night[1]);
    return start < end ? [[start, end]] : [];
  })) : [];
  const minutes = (ms: number) => ms / 60_000;
  return {
    asleep: minutes(spanMs(asleep)), light: minutes(spanMs(staged.light)), deep: minutes(spanMs(staged.deep)), rem: minutes(spanMs(staged.rem)),
    unspecified: minutes(spanMs(staged.unspecified)), awake: minutes(spanMs(awake) - sharedMs(awake, asleep)),
  };
};
export const healthSleepContextV1Schema = z.discriminatedUnion('reducer_version', [
  z.strictObject({
    ...sleepContextAt,
    reducer_version: z.literal('asleep-interval-union.v1'),
    intervals: z.array(z.strictObject({ ...sleepIntervalAt, kind: z.enum(['asleep', 'in_bed']) }).refine(inOrder, 'invalid sleep interval')).max(128),
  }),
  sleepContextV2Schema.refine(context => reduceSleepContextV2(context) !== null, 'differently staged sleep intervals overlap'),
]).superRefine((sleep, context) => {
  if (new Set(sleep.contributor_ids).size !== sleep.contributor_ids.length || sleep.intervals.some(interval => !sleep.contributor_ids.includes(interval.contributor_id))) context.addIssue({ code: 'custom', message: 'invalid sleep contributors' });
});
// A night's stage totals in minutes, on its time-asleep reading. light + deep + rem + unspecified is the time asleep.
const stageMinutes = z.number().finite().min(0).max(1440);
export const healthSleepStagesV1Schema = z.strictObject({ light: stageMinutes, deep: stageMinutes, rem: stageMinutes, unspecified: stageMinutes, awake: stageMinutes });

// Identity. A point record (a sample the OS stored, a workout, one SpO2 reading) uses its OS record id
// and revision 0 unless the OS edits it. A window signal is one fixed local-hour bucket: the same hour
// always has the same bounds, so its sample_id (a hash of source, signal and bucket start) never depends
// on when it was read. Only the current hour grows, and its revision is the observation time in epoch
// seconds, which only increases and survives a reinstall. Daily totals are the backend's sum of buckets.
// A sleep reading takes its id from source, signal and waking_day, so a late stage or a second source
// replaces the session instead of adding a second one.
// Sleep definitions: sleep_duration is the minutes of the union of asleep intervals; sleep_efficiency is
// asleep minutes divided by in-bed minutes; sleep_midpoint is the local minute of day, in the reading's
// zone, of the midpoint between the first asleep start and the last asleep end. A time-asleep reading from a v2 context
// carries its stage totals, which are that context's reducer output to within a minute.
const sampleCommon = {
  sample_id: sampleIdV1,
  origin: healthSampleOriginV1Schema.optional(),
  sleep_context: healthSleepContextV1Schema.optional(),
  revision: epochV1,
  start_at: healthInstantV1Schema,
  end_at: healthInstantV1Schema,
  day: healthDayV1Schema,
  utc_offset_minutes: z.int().min(-840).max(840),
};
const hrvMethodV1 = z.enum(['rmssd', 'sdnn']);
const WINDOW_SIGNALS: readonly string[] = ['heart_rate_window', 'hrv_window', 'steps_window', 'active_energy_window', 'daylight_duration', 'movement_duration', 'stand_hour', 'heart_rate_bins_window'];
const HOUR_MS = 3_600_000;
// The bucket is exactly one hour and starts on the hour of the reading's own offset (so +05:30 and +05:45
// zones align on their local clock, not the UTC clock).
const isLocalHourBucket = (sample: { start_at: string; end_at: string; utc_offset_minutes: number }) => {
  const start = Date.parse(sample.start_at);
  return Date.parse(sample.end_at) - start === HOUR_MS && (start + sample.utc_offset_minutes * 60_000) % HOUR_MS === 0;
};
const bpm = z.number().finite().positive().max(300);
// A time-asleep reading from a v2 context carries that context's stage totals, and only such a reading does: stages without
// the intervals they come from, or a v2 night's time asleep without its stages, is not one reading.
const stagesMatchContext = (sample: { method?: string | undefined; value: number; sleep_context?: z.infer<typeof healthSleepContextV1Schema> | undefined; stages?: HealthSleepStagesV1 | undefined }): boolean => {
  const context = sample.sleep_context?.reducer_version === 'asleep-interval-union.v2' ? sample.sleep_context : null;
  const asleep = sample.method === undefined || sample.method === 'asleep_duration';
  if (!sample.stages) return !(context && asleep);
  const reduced = context && asleep ? reduceSleepContextV2(context) : null;
  if (!reduced) return false;
  const { light, deep, rem, unspecified, awake } = sample.stages;
  const near = (a: number, b: number) => Math.abs(a - b) <= 1;
  return near(light, reduced.light) && near(deep, reduced.deep) && near(rem, reduced.rem) && near(unspecified, reduced.unspecified) && near(awake, reduced.awake)
    && near(light + deep + rem + unspecified, sample.value);
};
// Health revision 5: what a coach reads from a session, body composition and stand hours. A build sends these from revision 5;
// a backend that does not know one rejects that reading alone (per-sample, revision 3), and an older build never sends them.
// A workout's type is `activity` and its minutes are `value`, as before; every key below is optional, so a type-minutes-energy
// workout is unchanged. Pace and speed are distance over minutes, so neither is sent.
export const HEALTH_COACH_REVISION_V1 = 5;
// Health revision 6: zones a phone builds on the highest heart rate it has seen in a workout, rather than a measured or entered
// maximum, name the basis observed_workout_peak, so the model can call them approximate. An older build never sends it.
export const HEALTH_OBSERVED_PEAK_REVISION_V1 = 6;
// Health revision 7: a food entry from the phone's health store, as the owner's food app wrote it. Its energy is the value;
// its grams and meal are kept when the store has them. A food's name is another app's text, so it never travels. An older
// build never sends one, and a backend that does not know it rejects that reading alone.
export const HEALTH_NUTRITION_REVISION_V1 = 7;
const grams = z.number().finite().min(0).max(1_000);
// Health revision 19 (first claimed as 11 on #1812; renumbered after 16 on beta-mvp and 17, 18 on open PRs): Waldo's own watch app reads beat intervals overnight and the phone sends the night's RMSSD from them, in
// its Health Connect batch, with origin read_api wear_sensor and Waldo's package. The intervals stay on the phone. That origin
// is admitted on an overnight RMSSD reading, and on the all-day kinds of revision 21, whatever revision the request names: the
// number gates no behaviour. An older build never sends it; an older backend rejects that reading alone.
export const HEALTH_WEAR_SENSOR_REVISION_V1 = 19;
export const HEALTH_WEAR_PACKAGE_V1 = 'com.heywaldo.app';
// Health revision 21 (19 is the watch's night, 20 is claimed by #2249): the watch app's all-day readings ride the same batch under the same origin: an hour's heart rate (its
// mean, lowest, highest and count) and steps, a blood-oxygen reading and a resting heart rate, each in its existing shape. A
// watch hour carries its own sample id, so it never replaces the phone's Health Connect hour at ingest. As with revision 19,
// the number gates no behaviour: the origin is admitted on these kinds whatever revision the request names.
export const HEALTH_WEAR_ALL_DAY_REVISION_V1 = 21;
const WEAR_ALL_DAY_SIGNALS: readonly string[] = ['heart_rate_window', 'steps_window', 'spo2', 'resting_heart_rate'];
// Health revision 23: the night the watch app saw asleep. Health Services on the watch reports when the wearer fell asleep and
// when they woke, with no stages, so the phone sends that night's time asleep (the union of its asleep spans, reducer v1, never
// a stage total) and its midpoint, in the same batch under the same origin. The phone sends it only for a waking day its Health
// Connect store holds no night for, under that night's own id, so a staged night from the store replaces it and the two are never
// added. As with 19 and 21 the number gates no behaviour: the origin is admitted on these readings whatever revision is named.
export const HEALTH_WEAR_SLEEP_REVISION_V1 = 23;
const isWearSleep = (sample: { signal: string; method?: string | undefined; stages?: unknown; sleep_context?: { reducer_version: string } | undefined }) =>
  (sample.signal === 'sleep_duration' && sample.method === 'asleep_duration' && sample.stages === undefined
    && (sample.sleep_context === undefined || sample.sleep_context.reducer_version === 'asleep-interval-union.v1'))
  || (sample.signal === 'sleep_midpoint' && sample.method === 'sleep_midpoint');
const isWearReading = (sample: { signal: string; method?: string | undefined; stages?: unknown; sleep_context?: { reducer_version: string } | undefined; origin?: { read_api: string; source_package_name: string | null } | undefined }) =>
  sample.origin?.read_api !== 'wear_sensor'
  || (sample.origin.source_package_name === HEALTH_WEAR_PACKAGE_V1
    && ((sample.signal === 'overnight_hrv' && sample.method === 'rmssd') || WEAR_ALL_DAY_SIGNALS.includes(sample.signal) || isWearSleep(sample)));
// Time in five heart-rate zones. The phone reads the beats and buckets them on the bounds it names, so the backend never sees a
// beat series: lower_bounds_bpm are where zones 2 to 5 start, rising, on the named basis. A provider that reports only zone
// durations (WHOOP's zone zero folds into zone 1) has no bounds. The zones' time fits inside the session, with a minute's slack.
const zoneSeconds = z.int().min(0).max(86_400);
export const healthWorkoutZonesV1Schema = z.strictObject({
  basis: z.enum(['heart_rate_reserve', 'max_heart_rate', 'provider', 'observed_workout_peak']),
  lower_bounds_bpm: z.tuple([bpm, bpm, bpm, bpm]).nullable(),
  seconds: z.tuple([zoneSeconds, zoneSeconds, zoneSeconds, zoneSeconds, zoneSeconds]),
}).refine(zones => zones.lower_bounds_bpm === null ? zones.basis === 'provider' : zones.lower_bounds_bpm.every((bound, i, all) => i === 0 || all[i - 1]! < bound),
  'zone bounds rise, and only a provider omits them');
// Apple's workout effort: `rated` is the owner's own 1-10 rating, `estimated` is Apple's estimate on the same scale.
export const healthWorkoutEffortV1Schema = z.strictObject({ score: z.number().finite().min(1).max(10), method: z.enum(['rated', 'estimated']) });
const watts = z.number().finite().min(0).max(2_000);
const workoutDetail = {
  distance_m: z.number().finite().min(0).max(1_000_000).optional(),
  elevation_gain_m: z.number().finite().min(0).max(20_000).optional(),
  avg_hr_bpm: bpm.optional(),
  max_hr_bpm: bpm.optional(),
  hr_zones: healthWorkoutZonesV1Schema.optional(),
  effort: healthWorkoutEffortV1Schema.optional(),
  running: z.strictObject({
    power_w: watts.optional(), cadence_spm: z.number().finite().min(0).max(300).optional(), stride_length_m: z.number().finite().min(0).max(4).optional(),
    vertical_oscillation_cm: z.number().finite().min(0).max(30).optional(), ground_contact_ms: z.number().finite().min(0).max(2_000).optional(),
  }).optional(),
  cycling: z.strictObject({ power_w: watts.optional(), cadence_rpm: z.number().finite().min(0).max(250).optional() }).optional(),
  // A swim's distance is distance_m.
  swimming: z.strictObject({ strokes: z.int().min(0).max(100_000) }).optional(),
  // Revision 24, a provider's workout only: its own strain, the share of the session its heart rate was recorded, and the net
  // change in altitude from start to end.
  strain: z.strictObject({ value: z.number().finite().min(0).max(21), method: z.literal('whoop') }).optional(),
  percent_recorded: z.number().finite().min(0).max(100).optional(),
  elevation_change_m: z.number().finite().min(-20_000).max(20_000).optional(),
};
// Health revision 15: an hour's heart rate as the seconds spent in each 5 bpm, split by whether a workout the platform holds covered
// them. The phone holds each device's sample until that device's next one, at most ten minutes, and counts a second once across
// devices, so a gap is uncovered time, not low time. Bins start at from_bpm; the first bin also takes anything slower and the last
// anything from 225 up. value is the seconds covered, both arrays summed. The beat stream, and any sample time, stays on the phone.
export const HEALTH_PASSIVE_LOAD_REVISION_V1 = 15;
export const HEALTH_HR_BIN_BPM_V1 = 5;
export const HEALTH_HR_BINS_TOP_BPM_V1 = 225;
const binSeconds = z.array(z.int().min(0).max(3_600)).min(1).max(40);
// Health revision 24: a cloud provider's own measures, kept as the provider stated them and labelled as its own. Every
// provider_* kind carries method 'whoop' (the provider whose model made it) and is never an input to Waldo's own Recovery,
// Form or Load: those read a closed list of kinds that does not include them. Only a provider source sends them, and the
// database stores a provider score only under a storage grant on copy HEALTH_PROVIDER_SCORES_CONSENT_VERSION_V1 or later.
// - provider_recovery: the provider's 0-100 recovery for the night it scores, with whether its model is still calibrating.
// - provider_day_strain: the provider's 0-21 strain for one physiological cycle, with that cycle's energy, heart rate and
//   steps; open while the cycle is running, when its end is the time the provider last scored it.
// - provider_sleep_need: the minutes of sleep the provider said a night needed, as its parts: the owner's baseline, the need
//   from sleep debt and from recent strain, and the reduction from recent naps (zero or less). value is their sum.
// - provider_sleep_performance and provider_sleep_consistency: the provider's 0-100 percentages for one night.
// A nap is its own session, never the night: its value is the minutes asleep the provider scored, or the record's span
// while it is unscored. skin_temperature is the provider's absolute skin temperature for the night, a kind of its own beside
// a watch's wrist temperature, never blended with it. max_heart_rate is the provider's own estimate of the owner's maximum;
// height is revision 22's point reading.
// A night's stage totals without the intervals they come from are stage_totals on its time-asleep reading (method
// provider_totals): light, deep, REM, awake, no-data and in-bed minutes, sleep cycles and disturbances. They never stand in for
// `stages`, which a phone reduces from intervals.
export const HEALTH_PROVIDER_SCORES_REVISION_V1 = 24;
export const healthProviderMethodV1Schema = z.literal('whoop');
const percent100 = z.number().finite().min(0).max(100);
const strain21 = z.number().finite().min(0).max(21);
const nightMinutes = z.number().finite().min(0).max(1440);
export const healthSleepStageTotalsV1Schema = z.strictObject({
  method: z.literal('provider_totals'),
  light: nightMinutes, deep: nightMinutes, rem: nightMinutes, awake: nightMinutes, no_data: nightMinutes, in_bed: nightMinutes,
  sleep_cycles: z.int().min(0).max(100), disturbances: z.int().min(0).max(1_000),
}).refine(totals => totals.light + totals.deep + totals.rem + totals.awake <= totals.in_bed + totals.no_data + 1, 'stage totals exceed the time in bed');
const totalsMatchAsleep = (sample: { method?: string | undefined; value: number; stages?: unknown; stage_totals?: z.infer<typeof healthSleepStageTotalsV1Schema> | undefined }): boolean =>
  !sample.stage_totals || ((sample.method === undefined || sample.method === 'asleep_duration') && sample.stages === undefined
    && Math.abs(sample.stage_totals.light + sample.stage_totals.deep + sample.stage_totals.rem - sample.value) <= 1);
const sleepNeedAddsUp = (need: { value: number; baseline_minutes: number; debt_minutes: number; strain_minutes: number; nap_minutes: number }): boolean =>
  Math.abs(need.baseline_minutes + need.debt_minutes + need.strain_minutes + need.nap_minutes - need.value) <= 1;
// The kinds that are a provider's own scores: stored only from a provider source, under a storage grant on its scores copy.
export const HEALTH_PROVIDER_SCORE_SIGNALS_V1 = ['provider_recovery', 'provider_day_strain', 'provider_sleep_need', 'provider_sleep_performance', 'provider_sleep_consistency'] as const;
export const HEALTH_PROVIDER_SIGNALS_V1 = [...HEALTH_PROVIDER_SCORE_SIGNALS_V1, 'nap', 'skin_temperature', 'max_heart_rate'] as const;
type BinsShape = { value: number; from_bpm: number; outside_workouts: readonly number[]; in_workouts: readonly number[] };
const binsAddUp = (bins: BinsShape): boolean =>
  bins.outside_workouts.length === bins.in_workouts.length
  && bins.from_bpm + HEALTH_HR_BIN_BPM_V1 * (bins.outside_workouts.length - 1) <= HEALTH_HR_BINS_TOP_BPM_V1
  && [...bins.outside_workouts, ...bins.in_workouts].reduce((a, b) => a + b, 0) === bins.value;
type WorkoutShape = { start_at: string; end_at: string; avg_hr_bpm?: number | undefined; max_hr_bpm?: number | undefined; hr_zones?: { seconds: readonly number[] } | undefined };
const isOneSession = (workout: WorkoutShape): boolean =>
  (workout.avg_hr_bpm === undefined || workout.max_hr_bpm === undefined || workout.avg_hr_bpm <= workout.max_hr_bpm)
  && (!workout.hr_zones || workout.hr_zones.seconds.reduce((a, b) => a + b, 0) <= (Date.parse(workout.end_at) - Date.parse(workout.start_at)) / 1000 + 60);
// Health revision 22: the kinds the phone's health store holds beyond revisions 1 to 21, so the owner's own data is not left
// on the phone. Hourly totals and means, single readings, blood pressure, the watch's alerts and ECG result, State of Mind and
// a workout's route. They are stored in the health plane under the owner's existing health consent, read only through
// get_health and query_health, and never reach memory, logs, traces' labels or R2. A workout's route is location: it is
// coarsened on the phone to at most 500 points at about 11 metres, with no altitude. Nothing here carries free text: a food's
// name, a note or a label the owner typed never travels, and an ECG's voltages and a route's exact path stay on the phone.
// Cycle tracking (menstrual flow, ovulation tests, cervical mucus) is not here: it needs its own consent, which no ruling writes yet.
// Bounds are plausibility limits that catch unit mistakes, never medical thresholds.
export const HEALTH_MORE_KINDS_REVISION_V1 = 22;

/** One kind's unit and plausible range. `whole` kinds are counts and are sent as integers. */
interface Rule { unit: string; min: number; max: number; whole?: boolean }

// Hourly totals, each the platform's own sum for one local hour (phone and watch already merged), as steps_window is.
export const HEALTH_MORE_SUM_SIGNALS_V1 = {
  flights_climbed_window: { unit: 'count', min: 0, max: 10_000, whole: true },
  basal_energy_window: { unit: 'kilocalories', min: 0, max: 1_000 },
  total_energy_window: { unit: 'kilocalories', min: 0, max: 30_000 },
  move_time_window: { unit: 'minutes', min: 0, max: 60 },
  stand_time_window: { unit: 'minutes', min: 0, max: 60 },
  wheelchair_pushes_window: { unit: 'count', min: 0, max: 100_000, whole: true },
  water_window: { unit: 'millilitres', min: 0, max: 20_000 },
  caffeine_window: { unit: 'milligrams', min: 0, max: 5_000 },
  fiber_window: { unit: 'grams', min: 0, max: 1_000 },
  sugar_window: { unit: 'grams', min: 0, max: 1_000 },
  sodium_window: { unit: 'milligrams', min: 0, max: 50_000 },
  saturated_fat_window: { unit: 'grams', min: 0, max: 1_000 },
  cholesterol_window: { unit: 'milligrams', min: 0, max: 10_000 },
  alcoholic_drinks_window: { unit: 'count', min: 0, max: 100 },
} as const satisfies Record<string, Rule>;


// Hourly mean, low and high of the store's readings of one kind, and how many there were, as heart_rate_window is. These kinds arrive many times
// an hour (each walk, each noise reading), so a reading each would swamp the batch for no gain.
export const HEALTH_MORE_MEAN_SIGNALS_V1 = {
  walking_speed_window: { unit: 'metres_per_second', min: 0, max: 10 },
  walking_step_length_window: { unit: 'centimetres', min: 0, max: 300 },
  walking_asymmetry_window: { unit: 'percent', min: 0, max: 100 },
  walking_double_support_window: { unit: 'percent', min: 0, max: 100 },
  running_speed_window: { unit: 'metres_per_second', min: 0, max: 15 },
  cycling_speed_window: { unit: 'metres_per_second', min: 0, max: 40 },
  speed_window: { unit: 'metres_per_second', min: 0, max: 100 },
  steps_cadence_window: { unit: 'steps_per_minute', min: 0, max: 400 },
  cycling_cadence_window: { unit: 'revolutions_per_minute', min: 0, max: 300 },
  environmental_audio_window: { unit: 'decibels_a', min: 0, max: 200 },
  headphone_audio_window: { unit: 'decibels_a', min: 0, max: 200 },
  physical_effort_window: { unit: 'kilocalories_per_hour_kilogram', min: 0, max: 30 },
} as const satisfies Record<string, Rule>;

// A reading the store keeps once, under its own id.
export const HEALTH_MORE_POINT_SIGNALS_V1 = {
  height: { unit: 'metres', min: 0.4, max: 2.8 },
  body_mass_index: { unit: 'kilograms_per_square_metre', min: 5, max: 100 },
  waist_circumference: { unit: 'centimetres', min: 20, max: 300 },
  bone_mass: { unit: 'kilograms', min: 0, max: 20 },
  body_water_mass: { unit: 'kilograms', min: 1, max: 200 },
  basal_metabolic_rate: { unit: 'kilocalories_per_day', min: 300, max: 10_000 },
  body_temperature: { unit: 'celsius', min: 30, max: 45 },
  basal_body_temperature: { unit: 'celsius', min: 30, max: 45 },
  blood_glucose: { unit: 'millimoles_per_litre', min: 0.5, max: 50 },
  atrial_fibrillation_burden: { unit: 'percent', min: 0, max: 100 },
  six_minute_walk_distance: { unit: 'metres', min: 0, max: 1_500 },
  walking_steadiness: { unit: 'percent', min: 0, max: 100 },
  stair_ascent_speed: { unit: 'metres_per_second', min: 0, max: 5 },
  stair_descent_speed: { unit: 'metres_per_second', min: 0, max: 5 },
  breathing_disturbances: { unit: 'count_per_hour', min: 0, max: 200 },
  uv_exposure: { unit: 'uv_index', min: 0, max: 20 },
} as const satisfies Record<string, Rule>;

export type HealthMoreSumSignalV1 = keyof typeof HEALTH_MORE_SUM_SIGNALS_V1;
export type HealthMoreMeanSignalV1 = keyof typeof HEALTH_MORE_MEAN_SIGNALS_V1;
export type HealthMorePointSignalV1 = keyof typeof HEALTH_MORE_POINT_SIGNALS_V1;
const RULES: Readonly<Record<string, Rule>> = { ...HEALTH_MORE_SUM_SIGNALS_V1, ...HEALTH_MORE_MEAN_SIGNALS_V1, ...HEALTH_MORE_POINT_SIGNALS_V1 };

const enumOf = <T extends Record<string, Rule>>(table: T) => z.enum(Object.keys(table) as [keyof T & string, ...(keyof T & string)[]]);
const value = z.number().finite();

// Alerts the Watch or the phone raised. Each is the alert itself, never the readings behind it.
export const healthAlertKindV1Schema = z.enum([
  'high_heart_rate', 'low_heart_rate', 'irregular_rhythm', 'low_cardio_fitness', 'low_walking_steadiness', 'loud_environment', 'loud_headphones',
]);
// An ECG recording's result and the average heart rate during it, as the Watch classified it. Never the voltages.
export const healthEcgClassificationV1Schema = z.enum([
  'sinus_rhythm', 'atrial_fibrillation', 'inconclusive_low_heart_rate', 'inconclusive_high_heart_rate', 'inconclusive_poor_reading', 'inconclusive_other', 'unrecognized',
]);
// A State of Mind log: how pleasant it felt (-1 very unpleasant to 1 very pleasant), whether it was a moment or the day, and the platform's own
// fixed label and association names. Never a note.
export const healthPlatformNameV1 = z.string().regex(/^[a-z][a-z_]{0,39}$/);
// A workout's route, coarsened on the phone: at most 500 points, evenly spaced along it, each [seconds from the route's start, latitude,
// longitude] with latitude and longitude rounded to 4 decimal places (about 11 metres). The exact path and altitude stay on the phone.
// A route is location.
export const HEALTH_ROUTE_MAX_POINTS_V1 = 500;
const routePoint = z.tuple([z.int().min(0).max(172_800), z.number().finite().min(-90).max(90), z.number().finite().min(-180).max(180)]);

/** The variants a health sample may take at revision 22, built on the caller's shared fields. */
export const healthMoreVariantsV1 = <Common extends z.ZodRawShape>(common: Common) => [
  z.strictObject({ ...common, signal: enumOf(HEALTH_MORE_SUM_SIGNALS_V1), unit: z.string(), value }),
  z.strictObject({ ...common, signal: enumOf(HEALTH_MORE_MEAN_SIGNALS_V1), unit: z.string(), value, min: value, max: value, n_samples: z.int().min(1).max(100_000) }),
  z.strictObject({ ...common, signal: enumOf(HEALTH_MORE_POINT_SIGNALS_V1), unit: z.string(), value }),
  z.strictObject({ ...common, signal: z.literal('blood_pressure'), unit: z.literal('millimetres_of_mercury'), value: z.number().finite().min(40).max(300), diastolic: z.number().finite().min(20).max(200) }),
  z.strictObject({ ...common, signal: z.literal('health_alert'), unit: z.literal('count'), value: z.literal(1), kind: healthAlertKindV1Schema }),
  z.strictObject({ ...common, signal: z.literal('ecg'), unit: z.literal('count'), value: z.literal(1), classification: healthEcgClassificationV1Schema, avg_hr_bpm: z.number().finite().positive().max(300).optional() }),
  z.strictObject({
    ...common, signal: z.literal('state_of_mind'), unit: z.literal('valence'), value: z.number().finite().min(-1).max(1),
    kind: z.enum(['momentary_emotion', 'daily_mood']), labels: z.array(healthPlatformNameV1).max(40), associations: z.array(healthPlatformNameV1).max(40),
  }),
  z.strictObject({
    ...common, signal: z.literal('workout_route'), unit: z.literal('count'), value: z.int().min(1).max(HEALTH_ROUTE_MAX_POINTS_V1),
    workout_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), points: z.array(routePoint).min(1).max(HEALTH_ROUTE_MAX_POINTS_V1),
  }),
] as const;

export const HEALTH_MORE_WINDOW_SIGNALS_V1: readonly string[] = [...Object.keys(HEALTH_MORE_SUM_SIGNALS_V1), ...Object.keys(HEALTH_MORE_MEAN_SIGNALS_V1)];
export const HEALTH_MORE_SIGNALS_V1 = [
  ...enumOf(HEALTH_MORE_SUM_SIGNALS_V1).options, ...enumOf(HEALTH_MORE_MEAN_SIGNALS_V1).options, ...enumOf(HEALTH_MORE_POINT_SIGNALS_V1).options,
  'blood_pressure', 'health_alert', 'ecg', 'state_of_mind', 'workout_route',
] as const;

type Loose = { signal: string; unit: string; value: number; start_at: string; end_at: string; utc_offset_minutes: number; [key: string]: unknown };
/** Whether a revision-22 sample is within its kind's rule: its unit and range, a local-hour bucket for a window, a mean inside its range, a route that counts. */
export const healthMoreSampleOkV1 = (sample: { signal: string }): boolean => {
  if (!(HEALTH_MORE_SIGNALS_V1 as readonly string[]).includes(sample.signal)) return true;
  const s = sample as Loose;
  const rule = RULES[s.signal];
  if (rule && !(s.unit === rule.unit && s.value >= rule.min && s.value <= rule.max && (!rule.whole || Number.isInteger(s.value)))) return false;
  if (HEALTH_MORE_WINDOW_SIGNALS_V1.includes(s.signal)) {
    const start = Date.parse(s.start_at);
    if (Date.parse(s.end_at) - start !== HOUR_MS || (start + s.utc_offset_minutes * 60_000) % HOUR_MS !== 0) return false;
  }
  if (s.signal in HEALTH_MORE_MEAN_SIGNALS_V1 && !((s.min as number) <= s.value && s.value <= (s.max as number))) return false;
  if (s.signal === 'blood_pressure' && !((s.diastolic as number) < s.value)) return false;
  if (s.signal === 'workout_route') {
    const points = s.points as readonly (readonly number[])[];
    return s.value === points.length && points.every((p, i, all) => i === 0 || all[i - 1]![0]! <= p[0]!);
  }
  return true;
};

// Bounds are plausibility limits that catch unit mistakes. They are not medical thresholds.
export const healthSampleV1Schema = z.discriminatedUnion('signal', [
  z.strictObject({ ...sampleCommon, signal: z.literal('sleep_duration'), unit: z.literal('minutes'), method: z.enum(['asleep_duration', 'time_in_bed', 'unknown']).optional(), value: z.number().finite().min(0).max(1440), stages: healthSleepStagesV1Schema.optional(), stage_totals: healthSleepStageTotalsV1Schema.optional() }),
  z.strictObject({ ...sampleCommon, signal: z.literal('sleep_efficiency'), unit: z.literal('ratio'), value: z.number().finite().min(0).max(1) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('sleep_midpoint'), unit: z.literal('local_minute'), method: z.literal('sleep_midpoint'), value: z.number().finite().min(0).max(1439.999) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('overnight_hrv'), unit: z.literal('milliseconds'), method: hrvMethodV1, value: z.number().finite().positive().max(1000) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('resting_heart_rate'), unit: z.literal('beats_per_minute'), method: z.enum(['overnight_resting', 'provider_resting_daily', 'resting_measurement', 'unknown']).optional(), value: bpm }),
  z.strictObject({ ...sampleCommon, signal: z.literal('daylight_duration'), unit: z.literal('minutes'), value: z.number().finite().min(0).max(60) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('movement_duration'), unit: z.literal('minutes'), value: z.number().finite().min(0).max(60) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('heart_rate_window'), unit: z.literal('beats_per_minute'), value: bpm, min: bpm, max: bpm, n_samples: z.int().min(1).max(100_000) }),
  // RMSSD is the canonical method. SDNN is a labelled fallback with its own baseline, never blended.
  z.strictObject({ ...sampleCommon, signal: z.literal('hrv_window'), unit: z.literal('milliseconds'), method: hrvMethodV1, value: z.number().finite().positive().max(1000), n_beats: z.int().min(10).max(1_000_000).optional() }),
  z.strictObject({ ...sampleCommon, signal: z.literal('spo2'), unit: z.literal('percent'), value: z.number().finite().min(50).max(100) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('respiratory_rate'), unit: z.literal('breaths_per_minute'), value: z.number().finite().min(4).max(80) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('steps_window'), unit: z.literal('count'), value: z.int().min(0).max(300_000) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('active_energy_window'), unit: z.literal('kilocalories'), value: z.number().finite().min(0).max(30_000) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('workout'), unit: z.literal('minutes'), activity: z.string().min(1).max(64), value: z.number().finite().min(0).max(1440), energy_kcal: z.number().finite().min(0).max(30_000).optional(), ...workoutDetail })
    .refine(isOneSession, 'workout heart rate or zones cannot be one session'),
  // The Apple Watch wellness tier. A build sends these only under health revision 3, so a backend that does not know one yet
  // rejects that reading, never the batch. Sleeping wrist temperature is one value per night: HealthKit's is absolute;
  // Health Connect's is the night's mean delta against its own baseline. The two have separate baselines, never blended.
  z.strictObject({ ...sampleCommon, signal: z.literal('wrist_temperature'), unit: z.literal('celsius'), method: z.enum(['absolute', 'baseline_delta']), value: z.number().finite() })
    .refine(sample => (sample.method === 'absolute' ? sample.value >= 25 && sample.value <= 42 : sample.value >= -5 && sample.value <= 5), 'wrist temperature outside its method scale'),
  z.strictObject({ ...sampleCommon, signal: z.literal('walking_heart_rate_average'), unit: z.literal('beats_per_minute'), value: bpm }),
  z.strictObject({ ...sampleCommon, signal: z.literal('vo2_max'), unit: z.literal('ml_per_kg_min'), value: z.number().finite().min(10).max(90) }),
  // The drop from peak workout heart rate to one minute after.
  z.strictObject({ ...sampleCommon, signal: z.literal('heart_rate_recovery'), unit: z.literal('beats_per_minute'), value: z.number().finite().min(0).max(120) }),
  // One mindful session: its minutes are its start to its end.
  z.strictObject({ ...sampleCommon, signal: z.literal('mindful_duration'), unit: z.literal('minutes'), value: z.number().finite().min(0).max(1440) }),
  // Revision 5. Body composition readings are point records, each as the scale or the owner entered it.
  z.strictObject({ ...sampleCommon, signal: z.literal('body_mass'), unit: z.literal('kilograms'), value: z.number().finite().min(20).max(400) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('body_fat_percentage'), unit: z.literal('percent'), value: z.number().finite().min(2).max(75) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('lean_body_mass'), unit: z.literal('kilograms'), value: z.number().finite().min(10).max(250) }),
  // One local hour: 1 when the owner stood and moved in it, 0 when the Watch saw the hour idle.
  z.strictObject({ ...sampleCommon, signal: z.literal('stand_hour'), unit: z.literal('count'), value: z.union([z.literal(0), z.literal(1)]) }),
  // Revision 7. One food entry, a point record under its store id.
  z.strictObject({
    ...sampleCommon, sleep_context: z.never().optional(), signal: z.literal('nutrition'), unit: z.literal('kilocalories'), value: z.number().finite().min(0).max(10_000),
    protein_g: grams.optional(), carbohydrate_g: grams.optional(), fat_g: grams.optional(), meal: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'unknown']).optional(),
  }),
  // Revision 15. An hour's heart rate as seconds per 5 bpm, inside and outside workouts.
  z.strictObject({
    ...sampleCommon, signal: z.literal('heart_rate_bins_window'), unit: z.literal('seconds'), value: z.int().min(1).max(3_600),
    from_bpm: z.int().min(30).max(HEALTH_HR_BINS_TOP_BPM_V1).refine(bpm => bpm % HEALTH_HR_BIN_BPM_V1 === 0, 'bins start on a multiple of 5 bpm'),
    bin_bpm: z.literal(HEALTH_HR_BIN_BPM_V1), outside_workouts: binSeconds, in_workouts: binSeconds,
  }).refine(binsAddUp, 'heart-rate bins are two equal arrays below the top bin whose seconds add up to value'),
  // Revision 22: the kinds beyond these (health-more-kinds.ts).
  ...healthMoreVariantsV1(sampleCommon),
  // Revision 24. A provider's own measures, and the kinds only a provider sends.
  z.strictObject({ ...sampleCommon, signal: z.literal('provider_recovery'), unit: z.literal('percent'), method: healthProviderMethodV1Schema, value: percent100, calibrating: z.boolean() }),
  z.strictObject({
    ...sampleCommon, signal: z.literal('provider_day_strain'), unit: z.literal('strain'), method: healthProviderMethodV1Schema, value: strain21, open: z.boolean(),
    energy_kcal: z.number().finite().min(0).max(30_000).optional(), avg_hr_bpm: bpm.optional(), max_hr_bpm: bpm.optional(), step_count: z.int().min(0).max(300_000).optional(),
  }).refine(cycle => cycle.avg_hr_bpm === undefined || cycle.max_hr_bpm === undefined || cycle.avg_hr_bpm <= cycle.max_hr_bpm, 'average heart rate above the maximum'),
  z.strictObject({
    ...sampleCommon, signal: z.literal('provider_sleep_need'), unit: z.literal('minutes'), method: healthProviderMethodV1Schema, value: nightMinutes,
    baseline_minutes: nightMinutes, debt_minutes: z.number().finite().min(-1440).max(1440), strain_minutes: nightMinutes, nap_minutes: z.number().finite().min(-1440).max(0),
  }).refine(sleepNeedAddsUp, 'sleep need is the sum of its parts'),
  z.strictObject({ ...sampleCommon, signal: z.literal('provider_sleep_performance'), unit: z.literal('percent'), method: healthProviderMethodV1Schema, value: percent100 }),
  z.strictObject({ ...sampleCommon, signal: z.literal('provider_sleep_consistency'), unit: z.literal('percent'), method: healthProviderMethodV1Schema, value: percent100 }),
  z.strictObject({ ...sampleCommon, signal: z.literal('nap'), unit: z.literal('minutes'), method: z.enum(['asleep_duration', 'span']), value: nightMinutes }),
  z.strictObject({ ...sampleCommon, signal: z.literal('skin_temperature'), unit: z.literal('celsius'), method: z.literal('absolute'), value: z.number().finite().min(25).max(42) }),
  z.strictObject({ ...sampleCommon, signal: z.literal('max_heart_rate'), unit: z.literal('beats_per_minute'), method: z.literal('provider_estimate'), value: z.number().finite().min(100).max(250) }),
]).refine(sample => Date.parse(sample.start_at) <= Date.parse(sample.end_at), 'sample end precedes start')
  .refine(sample => !(WINDOW_SIGNALS.includes(sample.signal) || HEALTH_MORE_WINDOW_SIGNALS_V1.includes(sample.signal)) || isLocalHourBucket(sample), 'window signals are fixed local-hour buckets')
  .refine(healthMoreSampleOkV1, 'unit or value outside the kind\'s rule, a mean outside its range, or a route that does not count')
  .refine(sample => sample.signal !== 'heart_rate_window' || (sample.min <= sample.value && sample.value <= sample.max), 'heart-rate window mean outside its range')
  .refine(sample => sample.signal !== 'sleep_duration' || stagesMatchContext(sample), 'sleep stages disagree with their intervals')
  .refine(sample => sample.signal !== 'sleep_duration' || totalsMatchAsleep(sample), 'stage totals belong on time asleep alone and add up to it')
  .refine(isWearReading, 'the watch origin is a kind Waldo\'s watch app sends, from Waldo\'s package');
export const healthSignalV1Schema = z.enum([
  'sleep_duration', 'sleep_efficiency', 'sleep_midpoint', 'overnight_hrv', 'resting_heart_rate', 'daylight_duration', 'movement_duration',
  'heart_rate_window', 'hrv_window', 'spo2', 'respiratory_rate', 'steps_window', 'active_energy_window', 'workout',
  'wrist_temperature', 'walking_heart_rate_average', 'vo2_max', 'heart_rate_recovery', 'mindful_duration',
  'body_mass', 'body_fat_percentage', 'lean_body_mass', 'stand_hour', 'nutrition', 'heart_rate_bins_window',
  ...HEALTH_MORE_SIGNALS_V1,
  ...HEALTH_PROVIDER_SIGNALS_V1,
]);
export const healthSampleDeletionV1Schema = z.strictObject({ sample_id: sampleIdV1, signal: healthSignalV1Schema, revision: epochV1 });
// anchor_before and anchor_after form an opaque compare-and-set cursor of at most 2048 characters; the app keeps its
// real per-type anchors on the phone. The server stores the last acknowledged anchor_after per owner and source.
// A null anchor_before is always accepted as a resync (readings are idempotent); a non-null anchor_before that
// differs from the stored one is anchor_conflict, and the client restarts from null.
export const healthIngestV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  consent_epoch: epochV1,
  timezone: healthTimezoneV1Schema,
  anchor_before: anchorV1.nullable(),
  anchor_after: anchorV1,
  samples: z.array(healthSampleV1Schema).max(HEALTH_INGEST_MAX_CHANGES_V1),
  deletions: z.array(healthSampleDeletionV1Schema).max(HEALTH_INGEST_MAX_CHANGES_V1),
}).refine(batch => batch.samples.length + batch.deletions.length <= HEALTH_INGEST_MAX_CHANGES_V1, 'batch exceeds 128 changes');
// Health revision 3: per-sample rejection. A build that names it has each change checked on its own, so one bad reading never
// fails an upload: the good changes are stored and the bad ones come back on the receipt by position, kind of reading and a
// closed reason, never by value. A build that does not name it keeps the all-or-nothing batch and never sees `rejected`, so
// it never gets a partial commit it could advance its anchor past without a trace.
// invalid_sample: the change is not a valid reading or deletion of a signal this backend knows (shape, unit, bounds, time).
// unsupported_signal: the signal is one this backend does not know yet; a newer build loses only that reading.
// revision_conflict: the same reading at the same revision was stored with other content; the app re-reads it and sends it
// at a higher revision.
// The anchor advances as for an accepted batch: the receipt is the trace of what was not stored.
export const HEALTH_PER_SAMPLE_REVISION_V1 = 3;
export const healthChangeRejectionReasonV1Schema = z.enum(['invalid_sample', 'unsupported_signal', 'revision_conflict']);
export const healthChangeRejectionV1Schema = z.strictObject({
  change: z.enum(['sample', 'deletion']),
  index: z.int().min(0).max(HEALTH_INGEST_MAX_CHANGES_V1 - 1),
  // Null when the change named no signal this backend knows.
  signal: healthSignalV1Schema.nullable(),
  reason: healthChangeRejectionReasonV1Schema,
});
// The server reads a revision-3 batch with this envelope, then each change on its own. The app still builds and checks its
// batch with healthIngestV1Schema.
export const healthIngestEnvelopeV1Schema = z.strictObject({
  ...healthIngestV1Schema.shape,
  samples: z.array(z.unknown()).max(HEALTH_INGEST_MAX_CHANGES_V1),
  deletions: z.array(z.unknown()).max(HEALTH_INGEST_MAX_CHANGES_V1),
}).refine(batch => batch.samples.length + batch.deletions.length <= HEALTH_INGEST_MAX_CHANGES_V1, 'batch exceeds 128 changes');
type HealthChangeRejectionV1 = z.infer<typeof healthChangeRejectionV1Schema>;
type HealthDeletionV1 = z.infer<typeof healthSampleDeletionV1Schema>;
export function checkHealthChangeV1(change: 'sample', index: number, value: unknown): { ok: true; change: z.infer<typeof healthSampleV1Schema> } | { ok: false; rejection: HealthChangeRejectionV1 };
export function checkHealthChangeV1(change: 'deletion', index: number, value: unknown): { ok: true; change: HealthDeletionV1 } | { ok: false; rejection: HealthChangeRejectionV1 };
export function checkHealthChangeV1(change: 'sample' | 'deletion', index: number, value: unknown) {
  const parsed = (change === 'sample' ? healthSampleV1Schema : healthSampleDeletionV1Schema).safeParse(value);
  if (parsed.success) return { ok: true, change: parsed.data };
  const named = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as { signal?: unknown }).signal : undefined;
  const signal = healthSignalV1Schema.safeParse(named);
  return {
    ok: false,
    rejection: { change, index, signal: signal.success ? signal.data : null, reason: typeof named === 'string' && !signal.success ? 'unsupported_signal' : 'invalid_sample' },
  };
}
export const healthIngestReceiptV1Schema = z.strictObject({
  request_id: healthRequestIdV1Schema,
  source: healthSourceV1Schema,
  consent_epoch: epochV1,
  accepted: z.int().nonnegative(),
  deleted: z.int().nonnegative(),
  ignored: z.int().nonnegative(),
  anchor_after: anchorV1,
  replayed: z.boolean(),
  // Present only for a request that named health revision 3 or later; empty when every change was taken.
  rejected: z.array(healthChangeRejectionV1Schema).max(HEALTH_INGEST_MAX_CHANGES_V1).optional(),
});

// Zone words carry their meaning, so direction cannot be confused across pillars: the better the
// recovery or form, the better the word; the heavier the day, the heavier the word.
export const healthRecoveryZoneV1Schema = z.enum(['excellent', 'solid', 'mixed', 'compromised']);
export const healthFormZoneV1Schema = z.enum(['energized', 'steady', 'flagging', 'depleted']);
export const healthWeightZoneV1Schema = z.enum(['light', 'moderate', 'heavy', 'peak']);
export const healthScoreUnavailableReasonV1Schema = z.enum([
  'not_linked', 'consent_required', 'consent_withdrawn', 'no_readings', 'baseline_immature', 'missing_sleep',
  'missing_resting_signal', 'stale_inputs', 'conflicting_inputs', 'intraday_inputs_unavailable', 'calendar_demand_unavailable',
]);
const scoreUnavailable = z.strictObject({ state: z.literal('unavailable'), reason: healthScoreUnavailableReasonV1Schema });
const algorithmVersion = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*\.v[0-9]+$/).max(64);
const activation = z.enum(['candidate_unaccepted', 'accepted']);
// Health revision 4: what a score leans on. Until the owner has fourteen days of their own readings, a score is anchored
// partly on a prior and is provisional; the label says so, so a number is never shown as personal when it is not. personal_days
// counts the owner's own days (up to a year), needed is the fourteen they need, and prior names what the rest leans on. A
// build that does not name revision 4 is never sent a baseline, and never sees a provisional pillar as a score: it reads
// it as baseline_immature, since it has nowhere to show the label.
export const HEALTH_BASELINE_REVISION_V1 = 4;
export const healthBaselineV1Schema = z.strictObject({
  state: z.enum(['provisional', 'personal']),
  personal_days: z.int().min(0).max(366),
  needed: z.literal(14),
  // age_sex is named now so a later prior drawn from the owner's age and sex adds no enum value an installed build reads.
  prior: z.enum(['age_sex', 'adults', 'none']),
});
// The phrases the backend writes for a driver: one of the owner's signals is outside their own usual range today, which way,
// and whether far. Closed, because the derived-row writer admits exactly these and the app maps each one to its own words.
// The runtime's driver subjects are the source; this list is spelled out because contracts cannot import the runtime, and a
// runtime test keeps the two equal.
export const healthDriverPhraseV1Schema = z.enum([
  'breathing rate above usual', 'breathing rate below usual', 'breathing rate far above usual', 'breathing rate far below usual',
  'wrist temperature above usual', 'wrist temperature below usual', 'wrist temperature far above usual', 'wrist temperature far below usual',
  'blood oxygen above usual', 'blood oxygen below usual', 'blood oxygen far above usual', 'blood oxygen far below usual',
  'awake time in the night above usual', 'awake time in the night below usual', 'awake time in the night far above usual', 'awake time in the night far below usual',
  'walking heart rate above usual', 'walking heart rate below usual', 'walking heart rate far above usual', 'walking heart rate far below usual',
]);
// A stretch of today, on the owner's local 24-hour clock, when energy is expected to peak or dip.
const clockTime = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
export const healthEnergyWindowV1Schema = z.strictObject({ start: clockTime, end: clockTime, kind: z.enum(['peak', 'dip']) });
const scoreAvailable = <Zone extends z.ZodType>(zone: Zone) => z.strictObject({
  state: z.literal('available'),
  score: z.number().finite().min(0).max(100),
  // Null while this algorithm version has no ratified zone bands; the app shows the score without a zone word.
  zone: zone.nullable(),
  algorithm_version: algorithmVersion,
  activation,
  confidence: z.number().finite().min(0).max(1).nullable(),
  hrv_method: hrvMethodV1.nullable(),
  // Shown only to a build that names health revision 4.
  baseline: healthBaselineV1Schema.optional(),
});
const pillar = <Zone extends z.ZodType>(zone: Zone) => z.union([scoreUnavailable, scoreAvailable(zone)]);
// Sleep debt over the last 14 nights. A window with a missing night is partial and gives no figure. debt_minutes weighs
// recent nights more (the last night 1, the oldest 0.5) and earns nothing back for extra sleep, so it is not a count of
// minutes missed; 14 whole nights of 1,440 minutes bound it.
export const healthSleepDebtV1Schema = z.union([
  scoreUnavailable,
  z.strictObject({ state: z.literal('partial'), confidence: z.number().finite().min(0).max(1), algorithm_version: algorithmVersion, activation }),
  z.strictObject({
    state: z.literal('available'), debt_minutes: z.number().finite().min(0).max(20_160), need_basis: z.enum(['owner_confirmed', 'own_average', 'blended_average']),
    algorithm_version: algorithmVersion, activation,
  }),
]);

// The owner's own sleep need, when they have stated one, in whole minutes and inside the range the score engine trusts (six to
// ten hours). null clears it, and the engine goes back to the owner's own nights. It is the owner's statement, not a reading:
// no source holds it, so one source's withdrawal leaves it, and account deletion removes it. The app reads it with GET and
// replaces it whole with PUT, which answers with what is now stored.
export const HEALTH_SLEEP_NEED_MIN_MINUTES_V1 = 360;
export const HEALTH_SLEEP_NEED_MAX_MINUTES_V1 = 600;
export const healthSleepNeedMinutesV1Schema = z.int().min(HEALTH_SLEEP_NEED_MIN_MINUTES_V1).max(HEALTH_SLEEP_NEED_MAX_MINUTES_V1);

// Health revision 13: what each score is made of, and the owner's own usual for each reading. A part is one row of a pillar's
// score: its own score, its share of the pillar, the points it adds (the points add up to the pillar's score), and which way the
// reading stood against the owner's usual. Direction describes a reading, never good or bad: a heavier day is not worse and a
// resting heart rate below its usual is not better. Both are served only to a build that names revision 13, and a build below
// it gets exactly the scores and history it had. Part keys and usual signals are closed lists spelled out here, because an
// installed build pins them strictly; a runtime test keeps the lists the producer draws from equal to these.
export const HEALTH_PARTS_REVISION_V1 = 13;
export const HEALTH_USUAL_WINDOW_DAYS_V1 = 30;
export const healthPartKeysV1 = {
  recovery: ['sleep', 'hrv', 'resting_heart_rate'],
  form: ['from_the_night', 'sleep_midpoint', 'daylight', 'movement', 'stress'],
  weight: ['calendar', 'tasks', 'messages', 'physical_load'],
} as const;
export const healthUsualSignalV1Schema = z.enum([
  'overnight_hrv', 'resting_heart_rate', 'sleep_midpoint', 'daylight', 'movement', 'stress_heart_rate',
  'breathing_rate', 'spo2', 'wrist_temperature', 'awake_time', 'walking_heart_rate', 'steps', 'active_energy', 'vo2_max',
]);
const usualSignals = healthUsualSignalV1Schema.options;
// Which statistic backs a signal. A component of a score reads against a centre and a predictive spread that a population
// prior may still be carrying (shrunk_predictive); every other signal against the plain mean and spread of the owner's own days
// (own_mean_sd), which is what the driver phrases use, so a band and a driver phrase never disagree.
const SHRUNK_SIGNALS: readonly string[] = ['overnight_hrv', 'resting_heart_rate', 'sleep_midpoint', 'daylight', 'movement', 'stress_heart_rate'];
const RESTING_METHODS: readonly string[] = ['overnight_resting', 'provider_resting_daily', 'resting_measurement', 'unknown', 'asleep_hours_low'];
export const healthUsualMethodV1Schema = z.enum(['rmssd', 'sdnn', 'overnight_resting', 'provider_resting_daily', 'resting_measurement', 'unknown', 'asleep_hours_low', 'absolute', 'baseline_delta']);
const usualMethodFits = (signal: string, method: string | null): boolean => {
  if (signal === 'overnight_hrv') return method === 'rmssd' || method === 'sdnn';
  if (signal === 'resting_heart_rate') return method !== null && RESTING_METHODS.includes(method);
  if (signal === 'wrist_temperature') return method === 'absolute' || method === 'baseline_delta';
  return method === null;
};
// low and high are one spread either side of the centre, in the signal's own unit; a natural-log signal is back-transformed, so
// its band is not symmetric. sleep_midpoint is a minute of the owner's local day, 0 to 1439, and its band may cross midnight: low
// is then later in the day than high, and the centre lies in the stretch from low through midnight to high.
const minuteOfDay = z.number().finite().min(0).max(1439.999999);
export const healthUsualV1Schema = z.strictObject({
  signal: healthUsualSignalV1Schema,
  method: healthUsualMethodV1Schema.nullable(),
  // personal once the owner's own days reach the fourteen needed, as the baseline label counts; provisional before.
  state: z.enum(['provisional', 'personal']),
  low: z.number().finite(), centre: z.number().finite(), high: z.number().finite(),
  own_days: z.int().min(0).max(HEALTH_USUAL_WINDOW_DAYS_V1),
  // How much of the centre is the owner's own data rather than a population prior, 0 to 1.
  own_share: z.number().finite().min(0).max(1),
  // The days short of the fourteen that make the band the owner's own: 0 once personal. The client never subtracts.
  days_until_personal: z.int().min(0).max(14),
  window_days: z.literal(HEALTH_USUAL_WINDOW_DAYS_V1),
  estimator: z.enum(['shrunk_predictive', 'own_mean_sd']),
}).refine(usual => usualMethodFits(usual.signal, usual.method), { error: 'the method belongs to the signal', path: ['method'] })
  .refine(usual => usual.estimator === (SHRUNK_SIGNALS.includes(usual.signal) ? 'shrunk_predictive' : 'own_mean_sd'), { error: 'the estimator belongs to the signal', path: ['estimator'] })
  .refine(usual => (usual.own_days >= 14) === (usual.state === 'personal'), { error: 'personal from fourteen own days', path: ['state'] })
  .refine(usual => usual.days_until_personal === Math.max(0, 14 - usual.own_days), { error: 'the days left are fourteen less the own days', path: ['days_until_personal'] })
  .refine(usual => usual.estimator === 'shrunk_predictive' || (usual.state === 'personal' && usual.own_share === 1), { error: 'an own-days band is the owner\'s own', path: ['own_share'] })
  .refine(usual => (usual.signal === 'sleep_midpoint'
    ? [usual.low, usual.centre, usual.high].every(minute => minuteOfDay.safeParse(minute).success)
      && (usual.low <= usual.centre && usual.centre <= usual.high || usual.low > usual.high && (usual.centre >= usual.low || usual.centre <= usual.high))
    : usual.low <= usual.centre && usual.centre <= usual.high), { error: 'the centre lies inside the band', path: ['centre'] });
export const healthUsualListV1Schema = z.array(healthUsualV1Schema).max(usualSignals.length)
  .refine(list => new Set(list.map(usual => usual.signal)).size === list.length, { error: 'one band per signal' });

export const healthPartDirectionV1Schema = z.enum(['above_usual', 'usual', 'below_usual']);
export const healthPartBaselineV1Schema = z.strictObject({
  state: z.enum(['provisional', 'personal']),
  own_days: z.int().min(0).max(HEALTH_USUAL_WINDOW_DAYS_V1),
  own_share: z.number().finite().min(0).max(1),
  days_until_personal: z.int().min(0).max(14),
}).refine(baseline => (baseline.own_days >= 14) === (baseline.state === 'personal'), { error: 'personal from fourteen own days', path: ['state'] })
  .refine(baseline => baseline.days_until_personal === Math.max(0, 14 - baseline.own_days), { error: 'the days left are fourteen less the own days', path: ['days_until_personal'] });
export const healthPartUnavailableReasonV1Schema = z.enum(['no_reading', 'baseline_immature']);
const partCommon = {
  state: z.literal('available'),
  score: z.number().finite().min(0).max(100),
  // The part's share of the pillar over the parts that had a reading, so the shares add up to 1, and the points it adds.
  share: z.number().finite().min(0).max(1),
  points: z.number().finite().min(0).max(100),
  // Null for a part that is judged against a need or is itself made of parts (sleep, from_the_night), not against a usual.
  direction: healthPartDirectionV1Schema.nullable(),
  // The usual bands, by signal, this part's direction is read against: the same estimate, so a value inside the band is a part
  // that is usual. Empty for a part with no band of its own.
  signals: z.array(healthUsualSignalV1Schema).max(3),
  baseline: healthPartBaselineV1Schema.nullable(),
};
const partOf = <Key extends z.ZodType>(key: Key) => z.union([
  z.strictObject({ key, ...partCommon }),
  z.strictObject({ key, state: z.literal('unavailable'), reason: healthPartUnavailableReasonV1Schema }),
]);
// The sleep part is read against the owner's need, and says which need and how it was found.
export const healthSleepPartV1Schema = z.union([
  z.strictObject({ key: z.literal('sleep'), ...partCommon, need_minutes: healthSleepNeedMinutesV1Schema, need_basis: z.enum(['owner_confirmed', 'own_average', 'blended_average']) }),
  z.strictObject({ key: z.literal('sleep'), state: z.literal('unavailable'), reason: healthPartUnavailableReasonV1Schema }),
]);
const partsOf = <Part extends z.ZodType<{ key: string }>>(part: Part, max: number) =>
  z.array(part).min(1).max(max).refine(parts => new Set(parts.map(entry => entry.key)).size === parts.length, { error: 'one row per part' });
export const healthRecoveryPartV1Schema = z.union([healthSleepPartV1Schema, partOf(z.enum(['hrv', 'resting_heart_rate']))]);
export const healthFormPartV1Schema = partOf(z.enum(healthPartKeysV1.form));
export const healthWeightPartV1Schema = partOf(z.enum(healthPartKeysV1.weight));
// The two rows the app's screens show, each the sum of two fine parts of one pillar, which stay as they are: Resting State
// (hrv and resting_heart_rate, in Recovery) and Circadian (sleep_midpoint and daylight, in Form). Score is the weighted mean of
// the two by the weights the pillar's formula already gives them, so share and points are the sums of the parts' and still add
// up to the pillar. Direction is the one both parts share and null when they differ: two readings have no common direction to
// average, and a score cannot stand in for one, since it says better or worse and not which way. With either part missing the
// group is unavailable, for that part's reason.
export const healthGroupKeysV1 = { resting_state: { pillar: 'recovery', parts: ['hrv', 'resting_heart_rate'] }, circadian: { pillar: 'form', parts: ['sleep_midpoint', 'daylight'] } } as const;
export const healthGroupKeyV1Schema = z.enum(['resting_state', 'circadian']);
const groupFits = (group: { key: 'resting_state' | 'circadian'; pillar: string }) => healthGroupKeysV1[group.key].pillar === group.pillar;
export const healthPartGroupV1Schema = z.union([
  z.strictObject({
    key: healthGroupKeyV1Schema, pillar: z.enum(['recovery', 'form']), state: z.literal('available'),
    score: z.number().finite().min(0).max(100), share: z.number().finite().min(0).max(1), points: z.number().finite().min(0).max(100),
    direction: healthPartDirectionV1Schema.nullable(), parts: z.array(z.string()).length(2),
    signals: z.array(healthUsualSignalV1Schema).max(3), baseline: healthPartBaselineV1Schema.nullable(),
  }).refine(group => groupFits(group) && group.parts.join() === healthGroupKeysV1[group.key].parts.join(), { error: 'the group is its pillar\'s two named parts', path: ['parts'] }),
  z.strictObject({ key: healthGroupKeyV1Schema, pillar: z.enum(['recovery', 'form']), state: z.literal('unavailable'), reason: healthPartUnavailableReasonV1Schema })
    .refine(groupFits, { error: 'the group belongs to its pillar', path: ['pillar'] }),
]);
// Present for a pillar only while that pillar is available, and only the pillars that are.
export const healthPartsV1Schema = z.strictObject({
  groups: z.array(healthPartGroupV1Schema).min(1).max(2).refine(groups => new Set(groups.map(group => group.key)).size === groups.length, { error: 'one row per group' }).optional(),
  recovery: partsOf(healthRecoveryPartV1Schema, healthPartKeysV1.recovery.length).optional(),
  form: partsOf(healthFormPartV1Schema, healthPartKeysV1.form.length).optional(),
  weight: partsOf(healthWeightPartV1Schema, healthPartKeysV1.weight.length).optional(),
});

// Health revision 14: the day's load as a score and today's hourly stress curve, each served by /scores only to a build that
// names revision 14 and only while its own switch is on. They are the server's numbers: the phone computes none of them. Today's
// Form curve is not here; it belongs to the calendar day contract.
export const HEALTH_BODY_DAY_REVISION_V1 = 14;
export const HEALTH_DAY_LOAD_VERSION_V1 = 'day-load.candidate.v1';
export const HEALTH_DAY_LOAD_WINDOW_DAYS_V1 = 28;
export const HEALTH_DAY_LOAD_BAND_MIN_DAYS_V1 = 14;
export const healthDayLoadMethodV1Schema = z.enum(['hr_zones', 'hr_zones_observed_peak', 'effort', 'minutes']);
const loadScore = z.number().finite().min(0).max(100);
// The owner's usual day load: one spread either side of the mean of the day scores they have had, over the observed days among
// the twenty-eight before today (a rest day scores 0, an unobserved day is no day), from fourteen such days. Below fourteen
// there is no band, only how many days are missing. It is in the score's own scale, so no client transforms it. Today's score is
// the load so far, so no verdict of it against the band is served.
export const healthDayLoadBandV1Schema = z.union([
  z.strictObject({ state: z.literal('personal'), low: loadScore, centre: loadScore, high: loadScore, own_days: z.int().min(HEALTH_DAY_LOAD_BAND_MIN_DAYS_V1).max(HEALTH_DAY_LOAD_WINDOW_DAYS_V1), days_until_personal: z.literal(0) })
    .refine(band => band.low <= band.centre && band.centre <= band.high, { error: 'the centre lies inside the band', path: ['centre'] }),
  z.strictObject({ state: z.literal('provisional'), own_days: z.int().min(0).max(HEALTH_DAY_LOAD_BAND_MIN_DAYS_V1 - 1), days_until_personal: z.int().min(1).max(HEALTH_DAY_LOAD_BAND_MIN_DAYS_V1) })
    .refine(band => band.days_until_personal === HEALTH_DAY_LOAD_BAND_MIN_DAYS_V1 - band.own_days, { error: 'the days left are fourteen less the own days', path: ['days_until_personal'] }),
]);
const dayLoadCommon = {
  state: z.literal('available'), activation: z.literal('candidate_unaccepted'), score: loadScore,
  // True when the zones were set from the highest heart rate seen, not a measured maximum.
  approximate: z.boolean(), window_days: z.literal(HEALTH_DAY_LOAD_WINDOW_DAYS_V1),
  band: healthDayLoadBandV1Schema,
};
const labelledApproximate = (load: { method: string; approximate: boolean }) => load.approximate === (load.method === 'hr_zones_observed_peak');

// Health revision 15: the day's load counting every observed minute (day-load.candidate.v2), not only workouts. Its parts are
// shares of the day's load, unit-free because the score is log-shaped. A day the passive part cannot be read for is v1, with the
// reason. Below revision 15 a v2 day is served as that day's v1 load, and no load carries parts.
export const HEALTH_DAY_LOAD_V2_VERSION_V1 = 'day-load.candidate.v2';
export const healthDayLoadPassiveReasonV1Schema = z.enum(['no_bins', 'sparse', 'no_zone_basis', 'zone_basis_low']);
const loadShare = z.number().finite().min(0).max(1);
const dayLoadPartsOf = <Passive extends z.ZodType>(passive: Passive) => z.strictObject({ workouts: z.strictObject({ share: loadShare }), passive });
const healthDayLoadV1PartsSchema = dayLoadPartsOf(z.strictObject({ state: z.literal('unavailable'), reason: healthDayLoadPassiveReasonV1Schema }))
  .refine(parts => parts.workouts.share === 0 || parts.workouts.share === 1, { error: 'without a passive part the workouts are all of the load, or there is none', path: ['workouts'] });
const healthDayLoadV2PartsSchema = dayLoadPartsOf(z.strictObject({ state: z.literal('available'), share: loadShare, observed_hours: z.int().min(12).max(25) }))
  .refine(parts => (parts.workouts.share === 0 && parts.passive.share === 0) || Math.abs(parts.workouts.share + parts.passive.share - 1) <= 0.001, { error: 'the parts\' shares add up to the load', path: ['workouts'] });
export const healthDayLoadV1Schema = z.union([
  z.strictObject({ ...dayLoadCommon, version: z.literal(HEALTH_DAY_LOAD_VERSION_V1), method: healthDayLoadMethodV1Schema, parts: healthDayLoadV1PartsSchema.optional() })
    .refine(labelledApproximate, { error: 'approximate is the observed-peak method', path: ['approximate'] }),
  z.strictObject({ ...dayLoadCommon, version: z.literal(HEALTH_DAY_LOAD_V2_VERSION_V1), method: z.literal('hr_zones_observed_peak'), approximate: z.literal(true), parts: healthDayLoadV2PartsSchema }),
  z.strictObject({ state: z.literal('unavailable'), reason: z.literal('no_readings') }),
]);

// Strain on the body at rest, by hour of today: each settled awake hour outside a workout and with little movement, against the
// same wall-clock hour on the owner's earlier days. 50 is the owner's usual hour and a point is 20 per spread, so higher is more
// strain; the band is read off the value (70 and up high, 30 and down low). An hour with no value says why, never zero.
export const HEALTH_STRESS_CURVE_VERSION_V1 = 'stress-curve.candidate.v1';
export const healthStressBandV1Schema = z.enum(['low', 'medium', 'high']);
export const healthStressHourReasonV1Schema = z.enum(['workout', 'moving', 'no_reading', 'baseline_immature']);
export const stressBandOf = (value: number): z.infer<typeof healthStressBandV1Schema> => (value >= 70 ? 'high' : value <= 30 ? 'low' : 'medium');
export const healthStressCurveV1Schema = z.strictObject({
  version: z.literal(HEALTH_STRESS_CURVE_VERSION_V1),
  hours: z.array(z.union([
    z.strictObject({ at: healthInstantV1Schema, value: loadScore, band: healthStressBandV1Schema }).refine(hour => hour.band === stressBandOf(hour.value), { error: 'the band is read off the value', path: ['band'] }),
    z.strictObject({ at: healthInstantV1Schema, value: z.null(), band: z.null(), reason: healthStressHourReasonV1Schema }),
  ])).min(1).max(24),
}).refine(curve => curve.hours.every((hour, i) => i === 0 || Date.parse(curve.hours[i - 1]!.at) < Date.parse(hour.at)), { error: 'hours run forward in time', path: ['hours'] })
  .refine(curve => curve.hours.some(hour => hour.value !== null), { error: 'a curve with no hour that has a value is no curve', path: ['hours'] });

export const healthScoresQueryV1Schema = z.strictObject({ day: healthDayV1Schema.optional() });
// compiled_at is the row's own compile time on the backend, never the read time and never a device clock.
export const healthScoresV1Schema = z.strictObject({
  day: healthDayV1Schema,
  timezone: healthTimezoneV1Schema,
  compiled_at: healthInstantV1Schema,
  freshness: z.enum(['fresh', 'stale', 'expired']),
  recovery: pillar(healthRecoveryZoneV1Schema),
  form: pillar(healthFormZoneV1Schema),
  weight: pillar(healthWeightZoneV1Schema),
  // Absent when the row was not computed with it, never a stand-in for zero debt.
  sleep_debt: healthSleepDebtV1Schema.optional(),
  // Revision 4 and later; absent when the row has none.
  drivers: z.array(healthDriverPhraseV1Schema).max(8).optional(),
  windows: z.array(healthEnergyWindowV1Schema).max(4).optional(),
  // Revision 13 and later; absent when the row has none.
  components: healthPartsV1Schema.optional(),
  usual: healthUsualListV1Schema.optional(),
  // Revision 14 and later; absent when the row has none. Today's row only.
  day_load: healthDayLoadV1Schema.optional(),
  stress_curve: healthStressCurveV1Schema.optional(),
});
// Builds pinned before the app took sleep_debt parse the scores strictly without it, so it is shown only to a build that
// names health revision 2 or later, whose pin always has it. A need that leans on the prior (blended_average) is a third
// word those pins do not have, so it is shown only from the baseline revision; below it the key is left out.
export const HEALTH_SLEEP_DEBT_REVISION_V1 = HEALTH_PROVIDER_REVISION_V1;
// No row to show for the day: a 200 with the reason, never a zero score.
export const healthScoresUnavailableV1Schema = z.strictObject({
  state: z.literal('unavailable'),
  day: healthDayV1Schema.nullable(),
  reason: healthScoreUnavailableReasonV1Schema.extract(['not_linked', 'consent_required', 'consent_withdrawn', 'no_readings']),
});
export const healthScoresResponseV1Schema = z.union([healthScoresV1Schema, healthScoresUnavailableV1Schema]);

// Score history for the app's chart: the last 7, 30 or 90 local days, ending on the owner's own today, served only to a build
// that names revision 4 (below it the route is not there). A day is its three pillars as /scores shows them, with the baseline
// label, and nothing else of the day: no reading, driver, window or sleep debt. A day with no row is left out, so the chart
// shows a gap and never a zero. backfilled is present only on a day recomputed from history that arrived late.
export const HEALTH_SCORES_HISTORY_REVISION_V1 = HEALTH_BASELINE_REVISION_V1;
export const HEALTH_SCORES_HISTORY_WINDOWS_V1 = [7, 30, 90] as const;
export const healthScoresHistoryQueryV1Schema = z.strictObject({ days: z.enum(['7', '30', '90']) });
const historyWindowDays = z.union([z.literal(7), z.literal(30), z.literal(90)]);
const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
export const healthScoresHistoryDayV1Schema = z.strictObject({
  day: healthDayV1Schema,
  recovery: pillar(healthRecoveryZoneV1Schema),
  form: pillar(healthFormZoneV1Schema),
  weight: pillar(healthWeightZoneV1Schema),
  backfilled: z.literal(true).optional(),
  // Revision 8 and later: the day's parts, as /scores shows them; absent when the row has none.
  components: healthPartsV1Schema.optional(),
});
export const healthScoresHistoryV1Schema = z.strictObject({
  state: z.literal('available'),
  window_days: historyWindowDays,
  from: healthDayV1Schema,
  to: healthDayV1Schema,
  days: z.array(healthScoresHistoryDayV1Schema).max(90),
}).refine(history => dayNumber(history.to) - dayNumber(history.from) + 1 === history.window_days, { error: 'from to to spans the window', path: ['to'] })
  .refine(history => history.days.every((row, i) => row.day >= history.from && row.day <= history.to && (i === 0 || history.days[i - 1]!.day < row.day)),
    { error: 'days fall inside the window, oldest first, once each', path: ['days'] });
// Nothing to show names no day: the window is the whole question.
export const healthScoresHistoryUnavailableV1Schema = healthScoresUnavailableV1Schema.extend({ day: z.null() });
export const healthScoresHistoryResponseV1Schema = z.union([healthScoresHistoryV1Schema, healthScoresHistoryUnavailableV1Schema]);

export const healthSettingsV1Schema = z.strictObject({ sleep_need_minutes: healthSleepNeedMinutesV1Schema.nullable() });

// The runtime may attach a short message; a client acts on `error` only.
export const healthApiErrorV1Schema = z.strictObject({
  error: z.enum(['invalid_request', 'not_linked', 'consent_required', 'consent_withdrawn', 'epoch_conflict', 'idempotency_conflict', 'anchor_conflict', 'sample_conflict', 'unavailable']),
  message: z.string().max(1000).optional(),
});

export const appHealthRoutesV1 = [
  { method: 'GET', path: '/app/v1/health/consents', response: healthConsentListV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/health/consents', request: healthConsentGrantV1Schema, response: healthConsentChangeV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: HEALTH_INGEST_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/health/consents/both', request: healthConsentBothV1Schema, response: healthConsentBothResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: HEALTH_INGEST_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/health/consents/withdraw', request: healthConsentWithdrawV1Schema, response: healthConsentChangeV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: HEALTH_INGEST_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/health/ingest', request: healthIngestV1Schema, response: healthIngestReceiptV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: HEALTH_INGEST_MAX_REQUEST_BYTES_V1 },
  { method: 'GET', path: '/app/v1/health/scores', query: healthScoresQueryV1Schema, response: healthScoresResponseV1Schema, authenticated: true, success_status: 200 },
  { method: 'GET', path: '/app/v1/health/scores/history', query: healthScoresHistoryQueryV1Schema, response: healthScoresHistoryResponseV1Schema, authenticated: true, success_status: 200 },
  { method: 'GET', path: '/app/v1/health/settings', response: healthSettingsV1Schema, authenticated: true, success_status: 200 },
  { method: 'PUT', path: '/app/v1/health/settings', request: healthSettingsV1Schema, response: healthSettingsV1Schema, authenticated: true, success_status: 200 },
] as const;

export type HealthIngestV1 = z.infer<typeof healthIngestV1Schema>;
export type HealthSampleV1 = z.infer<typeof healthSampleV1Schema>;
export type HealthScoresV1 = z.infer<typeof healthScoresV1Schema>;
export type HealthScoresResponseV1 = z.infer<typeof healthScoresResponseV1Schema>;
export type HealthSettingsV1 = z.infer<typeof healthSettingsV1Schema>;

// The health revision this backend serves and the handshake advertises: the highest of the revision constants above. A new
// revision constant joins this list, and a test keeps the advertised number at or above every HEALTH_*_REVISION_V1 export.
export const HEALTH_CONTRACT_REVISION_V1 = Math.max(
  HEALTH_PROVIDER_REVISION_V1, HEALTH_SELF_REPORT_REVISION_V1, HEALTH_COACH_REVISION_V1, HEALTH_OBSERVED_PEAK_REVISION_V1, HEALTH_NUTRITION_REVISION_V1,
  HEALTH_WEAR_SENSOR_REVISION_V1, HEALTH_WEAR_ALL_DAY_REVISION_V1, HEALTH_PASSIVE_LOAD_REVISION_V1, HEALTH_PER_SAMPLE_REVISION_V1, HEALTH_BASELINE_REVISION_V1,
  HEALTH_PARTS_REVISION_V1, HEALTH_BODY_DAY_REVISION_V1, HEALTH_MORE_KINDS_REVISION_V1, HEALTH_WEAR_SLEEP_REVISION_V1, HEALTH_PROVIDER_SCORES_REVISION_V1,
  HEALTH_ONE_YES_REVISION_V1,
);
