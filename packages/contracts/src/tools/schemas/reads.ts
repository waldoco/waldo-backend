import { z } from 'zod';
import { docProviderSchema, docReadResultSchema } from '../../adapters/doc';
import { iso8601Schema } from '../../core/error';
import { hallTypeSchema } from '../../memory/hall';
import { lifeAreaSchema } from '../../memory/area';
import { sourceTaintSchema } from '../../memory/sanitise';
import { connectIntentSchema } from '../connect-intent';
import { deviceCalendarDetailsV1 } from '../../app/device-context';

// Model-supplied argument shapes for the read-cluster tools (ADR-0008/0021 surface). The
// dispatcher validates args at the PreToolUse Zod gate (ADR-0032) before any handler runs,
// so every bound here is a hard ceiling on what the model can request — strictObject makes
// a smuggled extra argument a parse failure, not a silent pass-through (ADR-0029).

// Instants, not strings: iso8601 admits non-UTC offsets, so lexicographic order can lie.
const dateRangeSchema = z
  .strictObject({ from: iso8601Schema, to: iso8601Schema })
  .refine((r) => Date.parse(r.from) <= Date.parse(r.to), {
    error: 'date_range must not end before it starts',
    path: ['to'],
  })
  .describe('from and to with seconds and a UTC offset, e.g. 2026-09-26T00:00:00+05:30');

export const getCrsArgsSchema = z.strictObject({
  range_days: z.int().min(1).max(90).default(1),
});
export type GetCrsArgs = z.infer<typeof getCrsArgsSchema>;

// The owner's own readings from the health plane, by local day, for the owner's own model context (the beta ruling
// lets them reach the model and owner-channel replies, never storage or egress). Days are the owner's local days,
// inclusive, at most 31, ending no later than today; the handler checks "today" in the owner's zone.
export const healthReadSignalSchema = z.enum([
  'sleep', 'sleep_midpoint', 'hrv', 'resting_hr', 'heart_rate', 'movement', 'daylight', 'workouts',
  'sleep_light', 'sleep_deep', 'sleep_rem', 'sleep_awake', 'sleep_efficiency', 'respiratory_rate', 'spo2', 'wrist_temperature',
  'walking_hr', 'hr_recovery', 'vo2_max', 'steps', 'active_energy', 'mindful',
  'body_mass', 'body_fat', 'lean_body_mass', 'stand_hours',
  // Food the owner's own app logged to the phone's health store: energy and the three macros, each a day's sum.
  'food_energy', 'protein', 'carbs', 'fat',
  // Heart rate variability through the waking day: the day's mean of the hourly readings taken while the owner was
  // awake by any source's time asleep. The overnight reading is `hrv`.
  'daytime_hrv',
  // The highest heart rate of each hour, a day's being its highest hour; and, hourly only, the seconds in each 5 bpm band.
  'heart_rate_peak', 'heart_rate_bins',
  // Health revision 22. Hourly totals and means, single readings, and the structured kinds (blood pressure, the watch's alerts, ECG
  // results, State of Mind and a workout's coarse route, which is location), each read from what the phone's health store sent.
  'flights_climbed', 'basal_energy', 'total_energy', 'move_time', 'stand_time', 'wheelchair_pushes', 'water', 'caffeine', 'fiber', 'sugar', 'sodium',
  'saturated_fat', 'cholesterol', 'alcoholic_drinks',
  'walking_speed', 'walking_step_length', 'walking_asymmetry', 'walking_double_support', 'running_speed', 'cycling_speed', 'speed', 'steps_cadence',
  'cycling_cadence', 'environmental_audio', 'headphone_audio', 'physical_effort',
  'height', 'body_mass_index', 'waist', 'bone_mass', 'body_water', 'basal_metabolic_rate', 'body_temperature', 'basal_body_temperature', 'blood_glucose',
  'afib_burden', 'six_minute_walk', 'walking_steadiness', 'stair_ascent_speed', 'stair_descent_speed', 'breathing_disturbances', 'uv_exposure',
  'blood_pressure', 'health_alerts', 'ecg', 'state_of_mind', 'workout_routes',
  // Health revision 24. WHOOP's own measures, as WHOOP stated them, never Waldo's: its recovery (0-100), its day strain (0-21),
  // the sleep it said a night needed and the part of that from sleep debt, and its sleep performance and consistency (0-100).
  // Naps (never the night), skin temperature in sleep (absolute, apart from wrist temperature), a provider night's time in bed,
  // sleep cycles and disturbances, and the provider's estimate of the owner's maximum heart rate. The rest of the sleep WHOOP
  // said a night needed (the owner's baseline, and the parts added for strain and taken off for naps), and its day's steps,
  // energy and average and highest heart rate.
  'whoop_recovery', 'whoop_strain', 'whoop_sleep_need', 'whoop_sleep_debt', 'whoop_sleep_performance', 'whoop_sleep_consistency',
  'naps', 'skin_temperature', 'time_in_bed', 'sleep_cycles', 'sleep_disturbances', 'max_hr',
  'whoop_sleep_baseline', 'whoop_sleep_need_strain', 'whoop_sleep_need_naps', 'whoop_steps', 'whoop_energy', 'whoop_day_avg_hr', 'whoop_day_max_hr',
]);
export type HealthReadSignal = z.infer<typeof healthReadSignalSchema>;
// The reads of health revision 24 that have no stored day value of their own for a baseline (WHOOP's scores, naps, skin
// temperature, maximum heart rate) or are read out of a night's record (time in bed, sleep cycles and disturbances).
export const HEALTH_READS_WITHOUT_BASELINE = ['whoop_recovery', 'whoop_strain', 'whoop_sleep_need', 'whoop_sleep_debt', 'whoop_sleep_performance',
  'whoop_sleep_consistency', 'naps', 'skin_temperature', 'time_in_bed', 'sleep_cycles', 'sleep_disturbances', 'max_hr',
  'whoop_sleep_baseline', 'whoop_sleep_need_strain', 'whoop_sleep_need_naps', 'whoop_steps', 'whoop_energy', 'whoop_day_avg_hr', 'whoop_day_max_hr'] as const;
const healthReadDaySchema = z.iso.date();
export const HEALTH_READ_MAX_DAYS = 31;
const dayOrdinal = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
// One health read for every kind of health data (one tool, the `what` it reads). readings, the default, is the owner's signals
// by local day; day, days and status are the derived scores row, the score history, and what exists. Each `what` takes only
// its own arguments; one object, not a union, so the definition the model sees stays an object.
export const HEALTH_READ_WHATS = ['readings', 'day', 'days', 'status'] as const;
export const HEALTH_SCORE_WINDOWS = [7, 30, 90] as const;
const ARGS_OF: Readonly<Record<(typeof HEALTH_READ_WHATS)[number], readonly string[]>> = {
  readings: ['signals', 'from', 'to', 'aggregation'], day: ['day'], days: ['window'], status: [],
};
export const getHealthArgsSchema = z
  .strictObject({
    what: z.enum(HEALTH_READ_WHATS).default('readings'),
    signals: z.array(healthReadSignalSchema).min(1).max(healthReadSignalSchema.options.length).optional(),
    from: healthReadDaySchema.optional(),
    to: healthReadDaySchema.optional(),
    aggregation: z.enum(['daily', 'summary', 'hourly', 'nightly']).optional().describe(
      'readings only, default daily. hourly: at most two days, for signals read by the hour. nightly: each night with its start and end. Means by day: heart_rate, daytime_hrv, respiratory_rate, spo2, hr_recovery.'),
    day: healthReadDaySchema.optional().describe('day only'),
    window: z.union(HEALTH_SCORE_WINDOWS.map(n => z.literal(n))).optional().describe('days only'),
  })
  .superRefine((args, ctx) => {
    const own = ARGS_OF[args.what];
    for (const key of ['signals', 'from', 'to', 'aggregation', 'day', 'window'] as const) {
      if (args[key] !== undefined && !own.includes(key)) ctx.addIssue({ code: 'custom', message: `${key} is not read by what=${args.what}`, path: [key] });
    }
    const required = args.what === 'readings' ? (['signals', 'from', 'to'] as const) : args.what === 'day' ? (['day'] as const) : args.what === 'days' ? (['window'] as const) : [];
    for (const key of required) if (args[key] === undefined) ctx.addIssue({ code: 'custom', message: `what=${args.what} needs ${key}`, path: [key] });
    if (args.from && args.to) {
      if (dayOrdinal(args.from) > dayOrdinal(args.to)) ctx.addIssue({ code: 'custom', message: 'from must not be after to', path: ['to'] });
      else if (dayOrdinal(args.to) - dayOrdinal(args.from) >= HEALTH_READ_MAX_DAYS) ctx.addIssue({ code: 'custom', message: `at most ${HEALTH_READ_MAX_DAYS} days`, path: ['to'] });
    }
  });
// `what` defaults to readings, so a caller that reads signals may leave it out.
export type GetHealthArgs = Omit<z.infer<typeof getHealthArgsSchema>, 'what'> & { what?: (typeof HEALTH_READ_WHATS)[number] };
export const HEALTH_READ_MAX_HOURLY_DAYS = 2;
// A wall-clock time in the owner's zone, to the minute, as the result's timezone reads it.
const healthReadLocalTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/);

export const healthReadUnitSchema = z.enum(['seconds', 'minutes', 'ms', 'bpm', 'minute_of_day', 'ratio', 'percent', 'breaths_per_minute', 'celsius', 'ml_per_kg_min', 'count', 'kcal', 'kg', 'g',
  'millilitres', 'milligrams', 'metres_per_second', 'centimetres', 'steps_per_minute', 'revolutions_per_minute', 'decibels_a', 'kilocalories_per_hour_kilogram', 'metres',
  'kilograms_per_square_metre', 'kilocalories_per_day', 'millimoles_per_litre', 'count_per_hour', 'uv_index', 'millimetres_of_mercury', 'valence', 'strain']);
// One workout as the watch measured it, from the same source as the workouts signal. A part the store holds in a shape this
// does not admit is left out, never the session. zone_minutes are minutes in heart-rate zones 1 to 5.
const sport = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape).partial();
const nonNegative = (max: number) => z.number().finite().min(0).max(max);
export const healthWorkoutSessionParts = {
  energy_kcal: nonNegative(30_000), distance_m: nonNegative(1_000_000), elevation_gain_m: nonNegative(20_000),
  avg_hr_bpm: z.number().finite().positive().max(300), max_hr_bpm: z.number().finite().positive().max(300),
  zone_minutes: z.tuple([nonNegative(1440), nonNegative(1440), nonNegative(1440), nonNegative(1440), nonNegative(1440)]),
  effort: z.strictObject({ score: z.number().finite().min(1).max(10), method: z.enum(['rated', 'estimated']) }),
  running: sport({ power_w: nonNegative(2_000), cadence_spm: nonNegative(300), stride_length_m: nonNegative(4), vertical_oscillation_cm: nonNegative(30), ground_contact_ms: nonNegative(2_000) }),
  cycling: sport({ power_w: nonNegative(2_000), cadence_rpm: nonNegative(250) }),
  swimming: sport({ strokes: z.int().min(0).max(100_000) }),
  // A provider's workout: its own strain (WHOOP's, 0-21), the share of the session its heart rate was recorded, and the net
  // change in altitude from start to end.
  strain: nonNegative(21), percent_recorded: nonNegative(100), elevation_change_m: z.number().finite().min(-20_000).max(20_000),
};
export const healthWorkoutSessionSchema = z.strictObject({
  day: healthReadDaySchema, activity: z.string().min(1).max(64), minutes: nonNegative(1440),
  ...Object.fromEntries(Object.entries(healthWorkoutSessionParts).map(([key, part]) => [key, part.optional()])) as { [K in keyof typeof healthWorkoutSessionParts]: z.ZodOptional<(typeof healthWorkoutSessionParts)[K]> },
}).refine(session => session.avg_hr_bpm === undefined || session.max_hr_bpm === undefined || session.avg_hr_bpm <= session.max_hr_bpm, 'average heart rate above the maximum');
export const HEALTH_READ_MAX_SESSIONS = 100;
export const healthReadUnavailableReasonSchema = z.enum(['consent_required', 'consent_withdrawn', 'not_linked', 'no_readings', 'read_failed']);
export const healthReadingsResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    timezone: z.string().min(1),
    from: healthReadDaySchema,
    to: healthReadDaySchema,
    read_at: z.iso.datetime(),
    signals: z.array(z.strictObject({
      signal: healthReadSignalSchema,
      unit: healthReadUnitSchema,
      source: z.enum(['apple', 'samsung', 'health_connect', 'whoop']),
      // A wrist temperature is absolute or a delta against the platform's own baseline, never the two blended.
      method: z.enum(['asleep', 'rmssd', 'sdnn', 'absolute', 'baseline_delta']).nullable(),
      // The signal's readings came from Waldo's own watch app, which the owner can be told as "your watch". Absent otherwise.
      from_watch: z.literal(true).optional(),
      // whoop_recovery only: whether WHOOP said its model was still calibrating for the newest night read.
      calibrating: z.boolean().optional(),
      // heart_rate's days and hours carry the lowest and highest its hourly windows saw, when every window held them.
      days: z.array(z.strictObject({ day: healthReadDaySchema, value: z.number().nullable(), min: z.number().optional(), max: z.number().optional() })).optional(),
      // Null when no asked day has a value: nothing is invented.
      summary: z.strictObject({ mean: z.number().nullable(), min: z.number().nullable(), max: z.number().nullable(), days_with_value: z.int().nonnegative() }).optional(),
      // An hourly read: each hour that has a value, oldest first, by its local start.
      hours: z.array(z.strictObject({ at: healthReadLocalTimeSchema, value: z.number(), min: z.number().optional(), max: z.number().optional() })).max(HEALTH_READ_MAX_HOURLY_DAYS * 25).optional(),
      // A nightly read: each night that has a value, oldest first, with its reading's local start and end.
      nights: z.array(z.strictObject({ day: healthReadDaySchema, from: healthReadLocalTimeSchema, to: healthReadLocalTimeSchema, value: z.number() })).max(HEALTH_READ_MAX_DAYS).optional(),
      // The structured kinds of revision 22 (blood_pressure, health_alerts, ecg, state_of_mind, workout_routes): each record oldest first,
      // with its day, local time and value (systolic, 1 for an alert or an ECG, valence, points in the route) and the kind's own keys as
      // stored under detail. A route's points are location.
      records: z.array(z.strictObject({ day: healthReadDaySchema, at: healthReadLocalTimeSchema.nullable(), value: z.number(), detail: z.record(z.string(), z.unknown()) })).optional(),
      // heart_rate_bins, hourly: each hour's seconds in 5 bpm bands from from_bpm, outside and inside workouts.
      bins: z.array(z.strictObject({ at: healthReadLocalTimeSchema, from_bpm: z.int().min(30).max(225), outside_workouts: z.array(z.int().nonnegative()).max(40), in_workouts: z.array(z.int().nonnegative()).max(40) })).max(HEALTH_READ_MAX_HOURLY_DAYS * 25).optional(),
    })).max(healthReadSignalSchema.options.length),
    // From the newest reading used: fresh within 36 hours, stale within 72, expired after (the source-data bounds of
    // ADR-0081 section 2).
    freshness: z.enum(['fresh', 'stale', 'expired']),
    // The share of asked signal-days that have a value, 0 to 1.
    coverage: z.number().min(0).max(1),
    // Daily reads that ask for workouts: each session, oldest first, at most the newest HEALTH_READ_MAX_SESSIONS.
    sessions: z.array(healthWorkoutSessionSchema).max(HEALTH_READ_MAX_SESSIONS).optional(),
  }),
  // next: what is true and what can be done, in words; it never carries a reading.
  z.strictObject({ state: z.literal('unavailable'), reason: healthReadUnavailableReasonSchema, next: z.string().min(1).max(400).optional() }),
]);
// A derived scores part as the health plane stored it (each part is checked by the plane's own validator when written). The
// read passes it on whole; a part the row lacks is left out, never filled.
const storedPart = z.record(z.string(), z.unknown());
// what=day: one local day's scores row. training_load is read from the newest scored day only, and says so on any other day.
export const healthDayResultSchema = z.strictObject({
  state: z.literal('available'), what: z.literal('day'), day: healthReadDaySchema, timezone: z.string().min(1), compiled_at: z.iso.datetime(),
  freshness: z.unknown().optional(),
  form: storedPart.nullable(), recovery: storedPart.nullable(), weight: storedPart.nullable(),
  parts: storedPart.optional(), usual: storedPart.optional(), day_load: storedPart.optional(), sleep_debt: storedPart.optional(),
  drivers: z.unknown().optional(), energy_windows: z.unknown().optional(), stress_curve: storedPart.optional(),
  training_load: z.union([storedPart, z.strictObject({ state: z.literal('unavailable'), reason: z.enum(['newest_day_only', 'not_computed']) })]),
});
// what=days: each day with a scores row, oldest first, with its parts.
export const healthDaysResultSchema = z.strictObject({
  state: z.literal('available'), what: z.literal('days'), from: healthReadDaySchema, to: healthReadDaySchema,
  days: z.array(z.strictObject({ day: healthReadDaySchema, form: storedPart.nullable(), recovery: storedPart.nullable(), weight: storedPart.nullable(), parts: storedPart.optional(), backfilled: z.literal(true).optional() })).max(90),
});
// what=status: what exists, never a reading. Each part says on its own when it could not be read.
const statusPart = <T extends z.ZodType>(part: T) => z.union([part, z.strictObject({ state: z.literal('unavailable'), reason: z.enum(['read_failed', 'not_linked']) })]);
export const healthStatusResultSchema = z.strictObject({
  state: z.literal('available'), what: z.literal('status'),
  consent: statusPart(z.array(z.strictObject({ source: z.string().min(1), purpose: z.string().min(1), status: z.string().min(1) }))),
  inventory: statusPart(z.array(z.strictObject({ source: z.string().min(1), kinds: z.array(z.strictObject({ signal: z.string().min(1), newest_at: z.string().nullable(), days: z.int().nonnegative(), first_day: z.string().nullable(), days_in_all: z.int().nonnegative() })) }))),
  long_history: statusPart(z.strictObject({ granted: z.boolean(), horizon: healthReadDaySchema.nullable(), uploads: z.array(z.strictObject({ source: z.string(), kind: z.string(), chunks: z.int().nonnegative(), samples: z.int().nonnegative() })) })),
  sleep_need_minutes: statusPart(z.number().nullable()),
});
export const getHealthResultSchema = z.union([healthReadingsResultSchema, healthDayResultSchema, healthDaysResultSchema, healthStatusResultSchema]);
export type GetHealthResult = z.infer<typeof getHealthResultSchema>;
export type HealthReadingsResult = z.infer<typeof healthReadingsResultSchema>;

// The owner's screen time as their phone sent it: one summary per device and local day, at most 31 days ending no later than
// today in the owner's zone. Stored summaries, not a live read of the phone: received_at says how fresh each one is.
export const SCREEN_TIME_TOOL_MAX_DAYS = 31;
export const getScreenTimeArgsSchema = z
  .strictObject({ from: healthReadDaySchema, to: healthReadDaySchema })
  .refine((args) => dayOrdinal(args.from) <= dayOrdinal(args.to), { error: 'from must not be after to', path: ['to'] })
  .refine((args) => dayOrdinal(args.to) - dayOrdinal(args.from) < SCREEN_TIME_TOOL_MAX_DAYS, { error: `at most ${SCREEN_TIME_TOOL_MAX_DAYS} days`, path: ['to'] });
export type GetScreenTimeArgs = z.infer<typeof getScreenTimeArgsSchema>;
const screenTimeMinutes = z.int().min(0).max(1440);
const screenTimeClock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/);
// device numbers the owner's phones 1, 2, ... in the order they first sent, so two phones are never added up.
export const screenTimeToolDaySchema = z.strictObject({
  day: healthReadDaySchema,
  device: z.int().min(1).max(8),
  coverage: z.enum(['complete', 'partial', 'none']),
  received_at: z.iso.datetime(),
  screen_on_minutes: screenTimeMinutes.optional(),
  pickups: z.int().min(0).max(10_000).optional(),
  unlocks: z.int().min(0).max(10_000).optional(),
  late_night_minutes: screenTimeMinutes.optional(),
  late_night_window: z.string().min(1).max(11),
  first_use_at: screenTimeClock.optional(),
  last_use_at: screenTimeClock.optional(),
  categories: z.array(z.strictObject({ category: z.string().min(1).max(32), minutes: screenTimeMinutes })).max(18).optional(),
  // When the phone was in use, local clock: each run of 15-minute periods with any use, and the minutes in use inside it. Empty means
  // the phone recorded no use; absent means the phone did not send its timeline.
  use_periods: z.array(z.strictObject({ from: screenTimeClock, to: screenTimeClock, minutes: screenTimeMinutes })).max(48).optional(),
});
export const getScreenTimeResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    from: healthReadDaySchema,
    to: healthReadDaySchema,
    // Oldest first.
    days: z.array(screenTimeToolDaySchema).max(SCREEN_TIME_TOOL_MAX_DAYS * 8),
  }),
  z.strictObject({ state: z.literal('unavailable'), reason: z.enum(['consent_required', 'consent_withdrawn', 'not_linked', 'no_data', 'read_failed']) }),
]);
export type GetScreenTimeResult = z.infer<typeof getScreenTimeResultSchema>;

// Where the owner's phones are, as they last said: each phone's time zone and, when it sent one, the city-level place the phone's
// own OS named, each with when it was observed and how many minutes ago that was. Never a cell or a coordinate. device numbers
// the owner's phones 1, 2, ... most recently heard from first. Nothing observed more than 30 days ago is kept.
export const getDeviceContextArgsSchema = z.strictObject({});
export type GetDeviceContextArgs = z.infer<typeof getDeviceContextArgsSchema>;
const deviceContextAge = z.int().min(0).max(31 * 24 * 60);
export const deviceContextToolDeviceSchema = z.strictObject({
  device: z.int().min(1).max(8),
  platform: z.enum(['ios', 'android']),
  timezone: z.string().min(1).max(64),
  timezone_observed_at: z.iso.datetime(),
  timezone_age_minutes: deviceContextAge,
  // null when the phone has sent only its zone; a place without names is a cell the OS could not name.
  place: z.strictObject({
    locality: z.string().min(1).max(80).optional(),
    region: z.string().min(1).max(80).optional(),
    country: z.string().regex(/^[A-Z]{2}$/).optional(),
    observed_at: z.iso.datetime(),
    age_minutes: deviceContextAge,
  }).nullable(),
});
// Each phone's next alarm (ISO with its offset) and scheduled bedtime (HH:MM), as the app last sent them, newest first. Read
// only while the owner lets Waldo use their health; shared false says the owner does not share health, not that none is set. Optional: absent
// where the device signals are off.
const clockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
export const deviceSleepPlanToolSchema = z.union([
  z.strictObject({ shared: z.literal(false) }),
  z.strictObject({ shared: z.literal(true), plans: z.array(z.strictObject({
    next_alarm_at: z.iso.datetime({ offset: true }).nullable(), bedtime: z.strictObject({ start: clockTime, end: clockTime }).nullable(),
    observed_at: z.iso.datetime(), age_minutes: z.int().min(0),
  })).max(8) }),
]);
export const getDeviceContextResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('available'), devices: z.array(deviceContextToolDeviceSchema).min(1).max(8), sleep_plan: deviceSleepPlanToolSchema.optional() }),
  z.strictObject({ state: z.literal('unavailable'), reason: z.enum(['consent_required', 'consent_withdrawn', 'not_linked', 'no_data', 'read_failed']), sleep_plan: deviceSleepPlanToolSchema.optional() }),
]);
export type GetDeviceContextResult = z.infer<typeof getDeviceContextResultSchema>;

// The owner's shared location points (contract app/contacts-location.ts), oldest first from since (default the last day; nothing
// older than 30 days is kept): each with its coordinates, accuracy, the place the phone named, if any, and whether it was an
// arrival, a departure, a travel edge or a plain point. Read only in the owner's own turn, while both location consents stand.
// A page holds LOCATION_PAGE points; next is the instant to pass back as since for the rest, null at the end.
export const getLocationHistoryArgsSchema = z.strictObject({ since: z.iso.datetime({ offset: true }).optional() });
export type GetLocationHistoryArgs = z.infer<typeof getLocationHistoryArgsSchema>;
export const locationHistoryPointSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy_m: z.number().positive().max(100_000),
  place: z.string().min(1).max(200).optional(),
  change: z.enum(['arrived', 'left', 'travel_started', 'travel_ended', 'point']),
});
export const getLocationHistoryResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('available'), points: z.array(locationHistoryPointSchema).min(1).max(500), next: z.iso.datetime({ offset: true }).nullable() }),
  z.strictObject({ state: z.literal('unavailable'), reason: z.enum(['consent_required', 'not_linked', 'owner_turn_only', 'no_data', 'read_failed']) }),
]);
export type GetLocationHistoryResult = z.infer<typeof getLocationHistoryResultSchema>;

// The events on the owner's phone calendars, as each phone last sent them (DEVICE_CALENDAR): what Waldo sees of a work
// Outlook or Exchange account, or a local calendar, that no connected account shows. phone numbers the owner's phones 1, 2, ...
// most recently heard from first; each says when it was read and how many minutes ago, and whether it shared times only or
// stopped at its cap (complete false). An event whose iCal UID matches a connected Google event is left out and counted;
// may_be_on_google marks one that could still be a Google event under another id. Default window: now to 24 hours ahead.
export const PHONE_CALENDAR_TOOL_MAX_EVENTS = 100;
export const PHONE_CALENDAR_TOOL_MAX_RANGE_MS = 16 * 24 * 60 * 60_000;
export const queryPhoneCalendarArgsSchema = z.strictObject({ date_range: dateRangeSchema.optional() })
  .refine(args => !args.date_range || (Date.parse(args.date_range.from) < Date.parse(args.date_range.to)
    && Date.parse(args.date_range.to) - Date.parse(args.date_range.from) <= PHONE_CALENDAR_TOOL_MAX_RANGE_MS), { error: 'a range that advances, of at most sixteen days', path: ['date_range'] });
export type QueryPhoneCalendarArgs = z.infer<typeof queryPhoneCalendarArgsSchema>;
const phoneNumber = z.int().min(1).max(8);
export const phoneCalendarToolEventSchema = z.strictObject({
  phone: phoneNumber,
  calendar: z.string().min(1).max(120).nullable(),
  account_type: z.enum(['local', 'exchange', 'google', 'icloud', 'caldav', 'other']),
  start: z.string().min(10).max(64),
  end: z.string().min(10).max(64),
  all_day: z.boolean(),
  title: z.string().min(1).max(300).optional(),
  location: z.string().min(1).max(300).optional(),
  availability: z.enum(['busy', 'free', 'tentative', 'unknown']),
  may_be_on_google: z.boolean(),
  // Kept only under calendar consent copy 2: who is invited, the organizer, notes, meeting link, the owner's answer, repeat rule.
  ...deviceCalendarDetailsV1,
});
export const queryPhoneCalendarResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    phones: z.array(z.strictObject({ phone: phoneNumber, observed_at: z.iso.datetime(), age_minutes: z.int().min(0), times_only: z.boolean(), complete: z.boolean() })).min(1).max(8),
    events: z.array(phoneCalendarToolEventSchema).max(PHONE_CALENDAR_TOOL_MAX_EVENTS),
    // Events in the range past the page, and phone events left out as the same as a connected Google event.
    more: z.int().min(0),
    on_google: z.int().min(0),
    // Whether the connected Google calendars could be read to compare.
    google_compared: z.boolean(),
  }),
  z.strictObject({ state: z.literal('unavailable'), reason: z.enum(['consent_required', 'no_data', 'read_failed']) }),
]);
export type QueryPhoneCalendarResult = z.infer<typeof queryPhoneCalendarResultSchema>;

// Today's and tomorrow's weather where the owner's most recently placed phone is, from the provider the place consent names
// (WeatherKit), asked with the cell's centre only. Metric units as the provider gives them. condition is the provider's own
// condition code (for example PartlyCloudy, Rain). place names the city the forecast is for and how old that reading is.
// The provider requires attribution: say the forecast is from Apple Weather when sharing it.
export const getWeatherArgsSchema = z.strictObject({});
export type GetWeatherArgs = z.infer<typeof getWeatherArgsSchema>;
// The provider's condition code, such as Clear or ScatteredThunderstorms: a word, never free text.
export const weatherConditionSchema = z.string().regex(/^[A-Z][A-Za-z]{0,39}$/);
const weatherCondition = weatherConditionSchema;
const celsius = z.number().min(-90).max(60);
// WeatherKit's daily forecast horizon: the tool gives every day it forecasts, from the owner's local today.
export const WEATHER_DAYS_MAX = 10;
export const weatherToolDaySchema = z.strictObject({
  date: healthReadDaySchema,
  condition: weatherCondition,
  high_c: celsius,
  low_c: celsius,
  precipitation_chance: z.number().min(0).max(1).optional(),
  precipitation_mm: z.number().min(0).max(2000).optional(),
  uv_max: z.int().min(0).max(20),
  sunrise: z.iso.datetime({ offset: true }).optional(),
  sunset: z.iso.datetime({ offset: true }).optional(),
});
export const getWeatherResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    source: z.literal('Apple Weather'),
    place: z.strictObject({
      locality: z.string().min(1).max(80).optional(),
      region: z.string().min(1).max(80).optional(),
      country: z.string().regex(/^[A-Z]{2}$/).optional(),
      // The zone the phone last reported, which can be newer than the place; the days' dates are in it.
      phone_timezone: z.string().min(1).max(64),
      observed_at: z.iso.datetime(),
      age_minutes: deviceContextAge,
    }),
    now: z.strictObject({ temperature_c: celsius, condition: weatherCondition, uv_index: z.int().min(0).max(20) }).optional(),
    days: z.array(weatherToolDaySchema).min(1).max(WEATHER_DAYS_MAX),
    read_at: z.iso.datetime({ offset: true }),
  }),
  z.strictObject({
    state: z.literal('unavailable'),
    reason: z.enum(['consent_required', 'consent_withdrawn', 'not_linked', 'no_place', 'provider_unavailable', 'read_failed']),
  }),
]);
export type GetWeatherResult = z.infer<typeof getWeatherResultSchema>;

// 'query_calendar' is the ADR-0040 rename of the legacy schedule read.
export const queryCalendarArgsSchema = z.strictObject({
  account: z.email().optional(),
  date_range: dateRangeSchema.optional(),
  calendar_id: z.string().min(1).max(254).default('primary'),
  page_token: z.string().min(1).max(4096).optional(),
  include_declined: z.boolean().default(false),
  limit: z.int().min(1).max(50).default(20),
  operation: z.enum(['list_events', 'list_calendars']).optional(),
  include_hidden: z.boolean().optional(),
}).refine(args => args.operation === 'list_calendars' || !args.page_token || Boolean(args.date_range), {error:'page_token requires the same explicit date_range',path:['date_range']})
  .refine(args => !args.date_range || Date.parse(args.date_range.from) < Date.parse(args.date_range.to), {error:'Calendar range must advance',path:['date_range']})
  .refine(args => args.operation !== 'list_calendars' || (!args.date_range && args.calendar_id === 'primary' && !args.include_declined), {error:'Calendar discovery does not accept an event query'})
  .refine(args => args.operation === 'list_calendars' || args.include_hidden === undefined, {error:'include_hidden applies only to Calendar discovery'});
export type QueryCalendarArgs = z.infer<typeof queryCalendarArgsSchema>;

// Provider receipt validation is also used after the proxy boundary, before claiming coverage. It names every field the
// connector reports: one it leaves out rejects the whole page. An event Waldo created, moved or cancelled carries the
// operation marker the approval desk reconciles by; one Waldo created carries waldo_made.
export const calendarPageSchema = z.strictObject({
  events: z.array(z.strictObject({
    id:z.string().min(1).max(1024),title:z.string().max(2000),start:z.string().min(1).max(64),end:z.string().min(1).max(64),all_day:z.boolean(),
    location:z.string().max(2000).optional(),description:z.string().optional(),attendees:z.int().min(0).optional(),etag:z.string().max(1024).optional(),operation_marker:z.string().min(1).max(1024).optional(),
    status:z.enum(['confirmed','tentative','cancelled']).optional(),updated:iso8601Schema.optional(),recurring_event_id:z.string().max(1024).optional(),original_start:iso8601Schema.optional(),source_url:z.string().max(2048).optional(),attendee_names:z.array(z.string().max(320)).max(50).optional(),
    attendee_emails:z.array(z.string().min(1).max(320)).max(20).optional(),conference_url:z.string().max(2048).optional(),attachments:z.array(z.strictObject({title:z.string().min(1).max(255),file_id:z.string().max(1024).optional()})).max(20).optional(),
    owner_status:z.enum(['organizer','accepted']).optional(),event_type:z.string().min(1).max(64).optional(),waldo_made:z.literal(true).optional(),ical_uid:z.string().min(1).max(1024).optional(),
  }).refine(event => {
    const time = event.all_day ? z.iso.date() : iso8601Schema;
    return time.safeParse(event.start).success && time.safeParse(event.end).success && Date.parse(event.start) < Date.parse(event.end);
  }, 'invalid Calendar event range')).max(50),
  next_page_token:z.string().min(1).max(4096).nullable(), fetched_count:z.int().min(0).max(50),
  account:z.strictObject({connection_id:z.string().min(1).max(1024).nullable(),email:z.string().min(1).max(320).nullable()}),
  observed_at:iso8601Schema,
}).refine(page=>page.fetched_count>=page.events.length,'returned events exceed fetched count');

// Connect intent is its own tool, never a side effect of a failed service call: the consent
// URL must be reachable on demand (owner direction 2026-09-24). feature names an ungranted account
// feature to offer, so an owner whose tools for it are left out can still get the button.
export const connectServiceArgsSchema = z.strictObject({
  service: z.enum(['google']),
  feature: connectIntentSchema.shape.feature,
});
export type ConnectServiceArgs = z.infer<typeof connectServiceArgsSchema>;

export const getCommunicationArgsSchema = z.strictObject({
  account: z.email().optional(),
  date_range: dateRangeSchema.optional(),
  // A page above 30 messages exceeds the inline tool-output limit and reaches the model as a stored-output pointer, not as mail.
  limit: z.int().min(1).max(30).default(10),
  page_token: z.string().min(1).optional(),
}).refine(args=>!args.page_token||Boolean(args.date_range),{error:'page_token requires the same explicit date_range',path:['date_range']});
export type GetCommunicationArgs = z.infer<typeof getCommunicationArgsSchema>;

// A1 gmail parity: free-text mail search (Gmail q passthrough; the handler appends
// after:/before: from the date range) and a single-thread body read. Both are read-only;
// the E1 verification-artifact quarantine runs on results before they reach model context.
export const searchCommunicationArgsSchema = z.strictObject({
  account: z.email().optional(),
  cursor: z.string().min(1).max(4096).optional(),
  query: z.string().min(1),
  date_range: dateRangeSchema.optional(),
  limit: z.int().min(1).max(20).default(10),
});
export type SearchCommunicationArgs = z.infer<typeof searchCommunicationArgsSchema>;

// People search over the owner's phone contacts, their Google contacts and "other contacts" (people they have mailed).
// Google matches name and address prefixes and returns names and addresses only. With no query, the phone's whole book is
// read a page at a time from cursor.
export const searchContactsArgsSchema = z.strictObject({
  account: z.email().optional(),
  query: z.string().min(1).max(100).optional(),
  cursor: z.int().min(0).max(100_000).optional(),
  limit: z.int().min(1).max(50).default(5),
});
export type SearchContactsArgs = z.infer<typeof searchContactsArgsSchema>;
// A match carries a name and addresses only; there is no field for phone, organisation or photo.
export const contactMatchSchema = z.strictObject({
  name: z.string().min(1).max(200).nullable(),
  emails: z.array(z.email().max(320)).min(1).max(3),
  source: z.enum(['contacts', 'other_contacts']),
});
export type ContactMatch = z.infer<typeof contactMatchSchema>;

export const readThreadArgsSchema = z.strictObject({
  account: z.email().optional(),
  cursor: z.string().min(1).max(4096).optional(),
  thread_id: z.string().min(1),
  limit: z.int().min(1).max(20).default(10),
  // Continue one long message body: the id of a message whose body_next_offset was returned, and that offset.
  body_message_id: z.string().min(1).max(128).optional(),
  body_offset: z.int().min(0).max(100_000_000).optional(),
}).refine(args => (args.body_message_id === undefined) === (args.body_offset === undefined), { error: 'body_message_id and body_offset go together', path: ['body_offset'] })
  .refine(args => args.body_message_id === undefined || args.cursor === undefined, { error: 'a body continuation does not take a thread cursor', path: ['cursor'] });
export type ReadThreadArgs = z.infer<typeof readThreadArgsSchema>;
// One file attached to one mail: the message id and part_id read_thread lists it under. offset continues a long file.
export const readMailAttachmentArgsSchema = z.strictObject({
  account: z.email().optional(),
  thread_id: z.string().min(1).max(256),
  message_id: z.string().min(1).max(128),
  part_id: z.string().regex(/^[0-9.]{1,64}$/),
  offset: z.int().min(0).max(100_000_000).optional(),
});
export type ReadMailAttachmentArgs = z.infer<typeof readMailAttachmentArgsSchema>;
// Waldo's estimate of the work one mail asks of the owner, in minutes, with its reason in words; due_at is the deadline the
// mail sets, when it sets one. owner_said: the owner gave this figure in their own words this turn.
export const MAIL_WEIGHT_MAX_MINUTES = 240;
export const weighMailArgsSchema = z.strictObject({
  account: z.email(),
  message_id: z.string().min(1).max(128),
  minutes: z.int().min(0).max(MAIL_WEIGHT_MAX_MINUTES),
  reason: z.string().trim().min(1).max(200),
  due_at: iso8601Schema.optional(),
  owner_said: z.boolean().optional(),
});
export type WeighMailArgs = z.infer<typeof weighMailArgsSchema>;

// 'all' is a read-filter sentinel, not a task state.
export const taskStatusFilterSchema = z.enum(['todo', 'in_progress', 'done', 'all']);
export type TaskStatusFilter = z.infer<typeof taskStatusFilterSchema>;

export const getTasksArgsSchema = z.strictObject({
  account: z.email().optional(),
  operation: z.enum(['list_tasks', 'list_task_lists']).optional(),
  task_list_id: z.string().min(1).max(1024).optional(),
  page_token: z.string().min(1).max(16_384).optional(),
  status: taskStatusFilterSchema.default('todo'),
  limit: z.int().min(1).max(100).default(20),
}).refine(args => args.operation !== 'list_task_lists' || (!args.task_list_id && args.status === 'todo'), {error:'Task-list discovery does not accept a task filter'});
export type GetTasksArgs = z.infer<typeof getTasksArgsSchema>;

const googleCollectionAccountSchema = z.strictObject({ connection_id: z.string().min(1).max(1024).nullable(), email: z.string().min(1).max(320).nullable() });
const googleCollectionReceipt = {
  next_page_token: z.string().min(1).max(16_384).nullable(), fetched_count: z.int().min(0).max(1000),
  account: googleCollectionAccountSchema, observed_at: iso8601Schema,
};
export const googleCalendarListPageSchema = z.strictObject({ ...googleCollectionReceipt, items: z.array(z.strictObject({ id: z.string().min(1).max(1024), title: z.string().max(2000), timezone: z.string().max(128).optional(), access_role: z.enum(['freeBusyReader', 'reader', 'writer', 'owner', 'writerWithoutPrivateAccess']), primary: z.boolean(), selected: z.boolean(), hidden: z.boolean(), etag: z.string().max(1024).optional() })).max(50) }).refine(page => page.fetched_count === page.items.length);
export const googleTaskListPageSchema = z.strictObject({ ...googleCollectionReceipt, items: z.array(z.strictObject({ id: z.string().min(1).max(1024), title: z.string().max(2000), updated: iso8601Schema.optional(), etag: z.string().max(1024).optional() })).max(100) }).refine(page => page.fetched_count === page.items.length);
export const googleTasksPageSchema = z.strictObject({ ...googleCollectionReceipt,
  task_list_ids: z.array(z.string().min(1).max(1024)).max(10),
  tasks: z.array(z.strictObject({ id: z.string().min(1).max(1024), title: z.string().max(2000), status: z.enum(['todo', 'done']), task_list_id: z.string().min(1).max(1024), due: iso8601Schema.optional(), updated: iso8601Schema.optional(), completed: iso8601Schema.optional(), notes: z.string().max(100_000).optional(), parent: z.string().max(1024).optional(), position: z.string().max(1024).optional(), web_view_link: z.string().max(2048).optional() })).max(100),
}).refine(page => page.fetched_count >= page.tasks.length && page.tasks.every(task => page.task_list_ids.includes(task.task_list_id)));
export type GoogleTasksPage = z.infer<typeof googleTasksPageSchema>;

// Drive reads over the REST adapter (explicit, no MCP). The query is a typed field the edge turns into
// a Drive query; the model never writes Drive query syntax. file_id is a closed id shape, not free text.
export const readDriveArgsSchema = z.strictObject({
  account: z.email().optional(),
  action: z.enum(['recent', 'search', 'get', 'content']),
  name_contains: z.string().min(1).max(200).optional(),
  file_id: z.string().regex(/^[A-Za-z0-9_-]{10,128}$/).optional(),
  page_size: z.int().min(1).max(50).default(10),
  page_token: z.string().min(1).max(2048).optional(),
  connection_id: z.string().min(1).max(256).optional(),
  expected_modified_time: z.string().datetime({ offset: true }).optional(),
  // content: where in the file's text to read from; the last read's next_offset.
  offset: z.int().min(0).optional(),
}).refine((a) => (a.action !== 'search' || a.name_contains !== undefined) && (a.action !== 'get' || a.file_id !== undefined) && (a.action !== 'content' || (a.file_id !== undefined && a.connection_id !== undefined && a.expected_modified_time !== undefined)), { message: 'search needs name_contains; get needs file_id; content needs file_id, connection_id and expected_modified_time from a current metadata read' });
export type ReadDriveArgs = z.infer<typeof readDriveArgsSchema>;

export const getMasterMetricsArgsSchema = z.strictObject({
  date: iso8601Schema.optional(),
});
export type GetMasterMetricsArgs = z.infer<typeof getMasterMetricsArgsSchema>;

export const getContextArgsSchema = z.strictObject({
  topic: z.string().min(1).max(200).optional(),
});
export type GetContextArgs = z.infer<typeof getContextArgsSchema>;

// Reads span all five halls; mutating memory writes live in ./writes.
export const readMemoryArgsSchema = z.strictObject({
  hall: hallTypeSchema.optional(),
  limit: z.int().min(1).max(50).default(10),
  query: z.string().min(1).max(500).optional(),
  // Only claims filed under this part of the owner's life; unsorted reads what is not filed yet.
  area: lifeAreaSchema.optional(),
  // Claims by id (the number in a c12 tag), as a stub in recall names them. An id this read may not show is left out,
  // the same as one that does not exist.
  ids: z.array(z.int().positive()).min(1).max(12).optional(),
  // Also read what used to be true: claims a later fact replaced, each with the dates it held. For a question about the past
  // ("when did I", "what changed"); the replaced ones are history, never current.
  include_replaced: z.boolean().optional(),
  // The people memory holds, each as a card (name, ring, relation, next date, last contact); with query, those whose name or
  // claims match it. Or one person (an id from a card) with what memory holds about them.
  people: z.boolean().optional(),
  person: z.int().positive().optional(),
}).refine((args) => args.ids === undefined || args.query === undefined, { error: 'read by ids or by query, not both', path: ['ids'] })
  .refine((args) => [args.ids, args.people || undefined, args.person].filter((value) => value !== undefined).length <= 1, { error: 'read ids, people or one person, not more than one', path: ['people'] });
export type ReadMemoryArgs = z.infer<typeof readMemoryArgsSchema>;
// A read shows each claim whole with its provenance; aliases are search keys and stay out. Untrusted claims never
// return. A claim past the read's byte budget is named in omitted_claim_ids, never cut.
export const readMemoryClaimSchema = z.strictObject({
  id: z.int().positive(),
  kind: z.string().min(1),
  text: z.string(),
  evidence: z.string(),
  source: z.string(),
  origin: z.string().refine(origin => origin !== 'untrusted').nullable(),
  source_ref: z.string().nullable(),
  verification_status: z.string(),
  supersedes_id: z.int().positive().nullable(),
  last_seen_at: z.string(),
  area: lifeAreaSchema.optional(),
  // When the fact began to hold and, once something replaced it, when it stopped.
  valid_from: z.string().nullable().optional(),
  valid_to: z.string().nullable().optional(),
  // How sure Waldo is of the claim, in the words "What Waldo knows" shows, and where it was learned (internal ids the model may
  // read with their tools; never a reading).
  confidence: z.strictObject({ level: z.enum(['high', 'medium', 'low']), reason: z.string().min(1) }).optional(),
  learned_from: z.array(z.strictObject({ kind: z.string().min(1), ref: z.string().min(1), label: z.string().min(1) })).optional(),
  // On a query read, how the claim was found: its rank in the words search, its rank in the meaning search and its similarity
  // there (cosine, -1 to 1). A weak match is shown as weak, never dropped; the reader judges it.
  match: z.strictObject({
    words_rank: z.int().positive().optional(),
    meaning_rank: z.int().positive().optional(),
    similarity: z.number().min(-1).max(1).optional(),
  }).optional(),
});
export const readMemoryResultSchema = z.strictObject({
  claims: z.array(readMemoryClaimSchema),
  omitted_claim_ids: z.array(z.int().positive()),
  complete: z.boolean(),
  authority: z.literal('context_only_not_action_approval'),
}).refine(result => result.complete === (result.omitted_claim_ids.length === 0), 'complete means no claim was omitted');
export type ReadMemoryResult = z.infer<typeof readMemoryResultSchema>;

// The model-facing bound of the episode FTS5 leg — episodeSearchArgsSchema (memory/episode)
// is the internal gateway shape; this seam additionally caps what the model may request.
// Two distinct modes. Search takes `query` (with optional limit and date_range). Exact-source
// takes `ref`, a value copied from a prior search hit, and returns that stored turn in
// full. The two never mix: a request names exactly one, and date_range is search-only.
// (limit carries a schema default, so it is inert in exact-source mode, not rejected.)
const searchEpisodesFields = {
  query: z.string().min(1).max(500).optional().describe('Keywords to search for. A snippet is a fragment of its turn; compare the times before taking a hit as the latest.'),
  ref: z.string().min(1).max(200).optional().describe('A ref from a hit, alone without query: returns that stored turn in full, or null if there is none.'),
  limit: z.int().min(1).max(20).default(5),
  date_range: dateRangeSchema.optional(),
};
const oneEpisodeMode = (args: Readonly<{ query?: string; ref?: string; date_range?: unknown }>, ctx: z.RefinementCtx) => {
  if ((args.query === undefined) === (args.ref === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'provide exactly one of query or ref', path: ['query'] });
  }
  if (args.ref !== undefined && args.date_range !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'date_range applies to query searches only', path: ['date_range'] });
  }
};
export const searchEpisodesArgsSchema = z.strictObject(searchEpisodesFields).superRefine(oneEpisodeMode);
// With the recall chain on, a search can keep to one surface the owner talked on (whatsapp, imessage, app, telegram).
export const searchEpisodesChainArgsSchema = z
  .strictObject({ ...searchEpisodesFields, surface: z.string().regex(/^[a-z]{1,16}$/).optional().describe('Only messages on this surface: whatsapp, imessage, app or telegram.') })
  .superRefine((args, ctx) => {
    oneEpisodeMode(args, ctx);
    if (args.ref !== undefined && args.surface !== undefined) ctx.addIssue({ code: 'custom', message: 'surface applies to query searches only', path: ['surface'] });
  });
export type SearchEpisodesArgs = z.infer<typeof searchEpisodesArgsSchema>;
export type SearchEpisodesChainArgs = z.infer<typeof searchEpisodesChainArgsSchema>;

// execute_action runs only a previously proposed-and-confirmed action: the confirmation
// token is the user's approval artifact from the ADR-0018 autonomy gate, never
// model-mintable content.
export const executeActionArgsSchema = z.strictObject({
  action_id: z.string().min(1),
  confirmation_token: z.string().min(1),
});
export type ExecuteActionArgs = z.infer<typeof executeActionArgsSchema>;

// — ADR-0049 general-agent tools — web_search / read_document / call_mcp_tool pull
// untrusted external text into the loop; they co-ship with the taint→privileged-action
// gate and are blocked from execution without it.

export const webSearchArgsSchema = z.strictObject({
  query: z.string().min(1).max(500),
  limit: z.int().min(1).max(10).default(5),
});
export type WebSearchArgs = z.infer<typeof webSearchArgsSchema>;

// B-tool-1: read-only browser. One shot: open the page in a real browser, extract, done.
// No act/observe here - bounded actions are a later slice with the approval gate.
export const browsePageArgsSchema = z.strictObject({
  retain_session: z.boolean().optional().describe('true to start an interactive journey: returns the page state and a session_handle for browse_act. Omit for a one-shot read.'),
  session_handle: z.string().min(1).max(80).optional().describe('From a prior observation, to continue that exact session; never a provider ID.'),
  provider: z.enum(['cloudflare_playwright', 'browserbase_stagehand_http_v3']).optional().describe('Ignored: the host always picks the browser.'),
  url: z.url().max(2000),
  instruction: z.string().min(1).max(1000),
});
export type BrowsePageArgs = z.infer<typeof browsePageArgsSchema>;

// B-tool-2: bounded in-page actions. observe-before-act seam, capped steps, deterministic
// stop before anything irreversible-looking (submit/pay/send/book...) - those need the
// approval gate, which is B-tool-3, not model judgment.
const browserCommandIntent = z.enum(['read', 'send']).optional();
export const browserTaskCommandSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('goto'), url: z.url().max(2000), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('click'), element_ref: z.string().min(1).max(80), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('type'), element_ref: z.string().min(1).max(80), value: z.string().min(1).max(1000).optional(), key: z.literal('Enter').optional(), intent: browserCommandIntent }).refine(value => (value.value !== undefined) !== (value.key !== undefined), 'Type needs exactly a value or Enter'),
  z.strictObject({ operation: z.literal('select'), element_ref: z.string().min(1).max(80), value: z.string().max(1000), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('set_checked'), element_ref: z.string().min(1).max(80), checked: z.boolean(), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('scroll'), delta: z.int().min(-2000).max(2000), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('read'), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('wait'), milliseconds: z.int().min(0).max(1000), intent: browserCommandIntent }),
  z.strictObject({ operation: z.literal('inspect') }),
  z.strictObject({ operation: z.literal('fill'), field_ref: z.string().min(1).max(80), value: z.string().min(1).max(1000) }),
  z.strictObject({ operation: z.literal('prepare_submit') }),
  z.strictObject({ operation: z.literal('verify') }),
  z.strictObject({ operation: z.literal('open_tab'), url: z.url().max(2000) }),
  z.strictObject({ operation: z.literal('switch_tab'), tab_ref: z.string().min(1).max(80) }),
  z.strictObject({ operation: z.literal('close_tab'), tab_ref: z.string().min(1).max(80) }),
  z.strictObject({ operation: z.literal('screenshot') }),
  z.strictObject({ operation: z.literal('cancel') }),
  z.strictObject({ operation: z.literal('owner_login'), reason: z.string().min(1).max(1000) }),
  z.strictObject({ operation: z.literal('resume_owner_login') }),
  z.strictObject({ operation: z.literal('download'), element_ref: z.string().min(1).max(80) }),
  z.strictObject({ operation: z.literal('back') }),
]);
export type BrowserTaskCommand = z.infer<typeof browserTaskCommandSchema>;
export const browseActArgsSchema = z.strictObject({
  provider: z.enum(['cloudflare_playwright', 'browserbase_stagehand_http_v3']).optional().describe('Ignored: the host always picks the browser.'),
  session_handle: z.string().min(1).max(80).optional(),
  url: z.url().max(2000),
  task: z.string().min(1).max(1000),
  max_actions: z.int().min(1).max(5).default(3),
  command: browserTaskCommandSchema.optional(),
  commits: z.boolean().optional().describe('True when the task is meant to submit, pay, send, book or otherwise commit something; every button press then waits for the owner\'s card.'),
});
export type BrowseActArgs = z.infer<typeof browseActArgsSchema>;

// provider imports the single doc-provider owner (adapters/doc) — the R2 scratch space is
// 'r2_scratch' in every schema; a bare 'scratch' literal is drift.
export const readDocumentArgsSchema = z.strictObject({
  doc_id: z.string().min(1),
  provider: docProviderSchema.optional(),
});
export type ReadDocumentArgs = z.infer<typeof readDocumentArgsSchema>;

// Stored large tool outputs (TE3): read ranges on demand instead of inline truncation.
export const readToolOutputArgsSchema = z.strictObject({
  id: z.string().min(1).max(64),
  offset: z.int().min(0).optional(),
  length: z.int().min(1).max(16_000).optional(),
});
export type ReadToolOutputArgs = z.infer<typeof readToolOutputArgsSchema>;

// MCP is a gated bridge, not a bypass around the typed registry: server must clear the
// dispatch-time server allowlist (ADR-0049), whose shape is deliberately unpinned here.
export const callMcpToolArgsSchema = z.strictObject({
  server: z.string().min(1).max(100),
  // MCP tool names run to 128 characters; the server's own list decides which exist.
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  // The owner's answers to a connected server's questions (an input_required result), sent with the same
  // call: handle names the questions, responses maps each question id to the owner's answer.
  answers: z.strictObject({ handle: z.string().min(1), responses: z.record(z.string(), z.unknown()) }).optional(),
});
export type CallMcpToolArgs = z.infer<typeof callMcpToolArgsSchema>;

// Finds tools on the MCP servers the owner connected: words to match, one server's full list, or the
// next page of a previous search. All optional: no arguments lists every server and its first tools.
export const searchMcpToolsArgsSchema = z.strictObject({
  query: z.string().min(1).optional(),
  server: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
});
export type SearchMcpToolsArgs = z.infer<typeof searchMcpToolsArgsSchema>;

// Results of the three general-agent tools are external-origin by construction, so the
// taint field pins the single owner's (memory/sanitise) non-null arm: an untainted
// web/document/MCP result is unrepresentable, not merely checked (ADR-0049).
const externalTaintSchema = sourceTaintSchema.unwrap();

// Hits mirror the doc-search privacy wall (ADR-0025): title + url + snippet only — page
// content enters model context solely via an explicit read.
export const webSearchHitSchema = z.strictObject({
  title: z.string().min(1),
  url: z.url(),
  snippet: z.string(),
});
export type WebSearchHit = z.infer<typeof webSearchHitSchema>;

export const webSearchResultSchema = z.strictObject({
  hits: z.array(webSearchHitSchema),
  source_taint: externalTaintSchema,
});
export type WebSearchResult = z.infer<typeof webSearchResultSchema>;

// The document body rides the DocAdapter read shape (adapters/doc), stamped tainted.
export const readDocumentResultSchema = z.strictObject({
  ...docReadResultSchema.shape,
  source_taint: externalTaintSchema,
});
export type ReadDocumentResult = z.infer<typeof readDocumentResultSchema>;

// MCP output is opaque provider JSON — z.json() rejects non-serialisable values at the
// seam; content-level trust is the taint gate's job, not this schema's.
export const callMcpToolResultSchema = z.strictObject({
  output: z.json(),
  source_taint: externalTaintSchema,
});
export type CallMcpToolResult = z.infer<typeof callMcpToolResultSchema>;

// Explicit provider availability, not a calendar-event pagination heuristic.
export const queryAvailabilityArgsSchema=z.strictObject({
 account:z.email().optional(),
 date_range:z.strictObject({from:iso8601Schema,to:iso8601Schema}).refine(r=>Date.parse(r.from)<Date.parse(r.to),'range must advance'),
 calendar_ids:z.array(z.string().min(1).max(254)).min(1).max(50).default(['primary']).refine(ids=>new Set(ids).size===ids.length,'duplicate calendar IDs'),
 duration_minutes:z.int().min(1).max(1440),
 work_windows:z.array(z.strictObject({start:iso8601Schema,end:iso8601Schema}).refine(w=>Date.parse(w.start)<Date.parse(w.end),'window must advance')).max(100).default([]),
});
export type QueryAvailabilityArgs=z.infer<typeof queryAvailabilityArgsSchema>;
