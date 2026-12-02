import { z } from 'zod';

// Device signals (contract `device`, revision 1): small pieces of the owner's own phone state that reach Waldo as inbox facts.
// The app sends them only when the sync handshake shows `device` served; a Worker without them, or with them off, answers 404.
//
// - Locale: the phone's language tag, sent with the time zone on POST /app/v1/device/timezone (core.ts). Kept as the phone's,
//   overwritten. It names a country for the crisis line when the zone names none; the zone decides first. No fact.
// - Power: the phone went on or off charge. One `device` fact (charging or unplugged).
// - App open: the owner opened the app, on which screen. One `app_open` fact; several opens from one phone within five minutes
//   are one fact (a cost and loop backstop, not a judgment), answered `coalesced`.
// - Unlock (revision 2): the owner unlocked the phone, as far as the app can see it (iOS: protected data became available while
//   the app could run; Android: the user-present broadcast while the app's process was alive), with how many minutes it sat
//   locked when the phone knows. One `device` fact (unlocked); unlocks from one phone within thirty minutes are one fact
//   (a cost and loop backstop, not a judgment), answered `coalesced`. Whether a pickup matters is the run's call.
// - Sleep plan: the next alarm and the bedtime the owner set on the phone. A schedule the owner chose, not a reading. Kept per
//   phone, overwritten, never a history, in the owner's object. Taken, read and kept only while the owner lets Waldo read their
//   health (the health plane's model-use consent); without it the call is refused health_consent_required, and withdrawing it
//   deletes what was kept. A change is one `device` fact (sleep_plan_changed) that carries no times; a run reads the times.
//
// - No consent of their own: locale, power, app opens and unlocks are owner-only device state, like the time zone and focus.
// - Every call is idempotent on request_id: a replay answers the first receipt (replayed true), the same id with another body is
//   refused idempotency_conflict. Nothing is refused for arriving late: each fact carries observed_at as its time, and the run
//   judges its age.
// - What reaches where: the facts reach the owner's runs; the locale and the sleep plan's times reach a run that reads them.
//   None of it reaches a log line, which carries codes and counts only. Account deletion removes it with the owner's object.
export const APP_DEVICE_CONTRACT_REVISION = 2;
export const APP_DEVICE_UNLOCK_REVISION_V1 = 2;
export const APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1 = 2_048;
export const APP_DEVICE_POWER_PATH = '/app/v1/device/power' as const;
export const APP_DEVICE_APP_OPEN_PATH = '/app/v1/device/app-open' as const;
export const APP_DEVICE_SLEEP_PLAN_PATH = '/app/v1/device/sleep-plan' as const;
export const APP_DEVICE_UNLOCK_PATH = '/app/v1/device/unlock' as const;
// fence: loop backstop. Opens or unlocks from one phone inside these windows are one fact, a cost and loop backstop (answered `coalesced`).
export const APP_DEVICE_APP_OPEN_COALESCE_MS_V1 = 5 * 60_000;
export const APP_DEVICE_UNLOCK_COALESCE_MS_V1 = 30 * 60_000;
// The app's own top-level screens. `other` covers a screen this list does not name yet.
export const APP_DEVICE_SCREENS_V1 = ['home', 'chat', 'form', 'knows', 'approvals', 'settings', 'onboarding', 'other'] as const;

// A BCP 47 language tag as the phone gives it: a language, then optional script, region and variant parts.
export const deviceLocaleV1Schema = z.string().max(35).regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,96}$/);
const observed = { request_id: requestId, device_id: z.uuid(), observed_at: z.iso.datetime({ offset: true }) };
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const devicePowerV1Schema = z.strictObject({ ...observed, state: z.enum(['charging', 'unplugged']) });
export const deviceAppOpenV1Schema = z.strictObject({ ...observed, screen: z.enum(APP_DEVICE_SCREENS_V1).optional() });
// locked_minutes: how long the phone sat locked before this unlock, when the phone knows; at most thirty days.
export const deviceUnlockV1Schema = z.strictObject({ ...observed, locked_minutes: z.int().min(0).max(43_200).optional() });
// Both keys are always sent; null clears one the owner turned off.
export const deviceSleepPlanV1Schema = z.strictObject({
  ...observed,
  next_alarm_at: z.iso.datetime({ offset: true }).nullable(),
  bedtime: z.strictObject({ start: clock, end: clock }).nullable(),
});
export const deviceSignalReceiptV1Schema = z.strictObject({ request_id: requestId, replayed: z.boolean(), status: z.enum(['accepted', 'coalesced']) });
// The runtime may attach a short message; a client acts on `error` only.
export const deviceSignalErrorV1Schema = z.strictObject({
  error: z.enum(['invalid_request', 'idempotency_conflict', 'health_consent_required', 'rate_limited', 'unavailable']),
  message: z.string().max(1000).optional(),
});

export const appDeviceSignalRoutesV1 = [
  { method: 'POST', path: APP_DEVICE_POWER_PATH, request: devicePowerV1Schema, response: deviceSignalReceiptV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: APP_DEVICE_APP_OPEN_PATH, request: deviceAppOpenV1Schema, response: deviceSignalReceiptV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: APP_DEVICE_UNLOCK_PATH, request: deviceUnlockV1Schema, response: deviceSignalReceiptV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: APP_DEVICE_SLEEP_PLAN_PATH, request: deviceSleepPlanV1Schema, response: deviceSignalReceiptV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_DEVICE_SIGNAL_MAX_REQUEST_BYTES_V1 },
] as const;

export type DevicePowerV1 = z.infer<typeof devicePowerV1Schema>;
export type DeviceAppOpenV1 = z.infer<typeof deviceAppOpenV1Schema>;
export type DeviceUnlockV1 = z.infer<typeof deviceUnlockV1Schema>;
export type DeviceSleepPlanV1 = z.infer<typeof deviceSleepPlanV1Schema>;
export type DeviceSignalReceiptV1 = z.infer<typeof deviceSignalReceiptV1Schema>;
