import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import {
  APP_DEVICE_APP_OPEN_COALESCE_MS_V1, APP_DEVICE_APP_OPEN_PATH, APP_DEVICE_POWER_PATH, APP_DEVICE_SLEEP_PLAN_PATH, APP_DEVICE_UNLOCK_COALESCE_MS_V1,
  APP_DEVICE_UNLOCK_PATH, deviceAppOpenV1Schema, deviceLocaleV1Schema, devicePowerV1Schema, deviceSleepPlanV1Schema, deviceUnlockV1Schema, type DeviceSignalReceiptV1,
} from '../../../contracts/src/app/device-signals';
import { md5Hex } from './md5';

// The owner object's side of the device contract (contracts app/device-signals.ts): power and app-open facts, the sleep plan
// the owner set on each phone, and the phone's locale. Codes only ever reach a log; times and the locale never do.
const DAY_MS = 24 * 60 * 60_000;
// The owner opening the app or unlocking the phone is the owner here now: the fact wakes a run within this window rather than the
// usual merge window, so Home is fresh while they look. It is long enough to take in what the app sends as it comes to the
// foreground (health, place, screen time) in the same run.
export const PRESENT_WAKE_MS = 15_000;
const LOCALE_KEY = 'device_locale_v1';
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;
type Inbox = Readonly<{ append(fact: InboxFactInput): unknown }>;
type Bedtime = Readonly<{ start: string; end: string }>;
export const DEVICE_SIGNAL_PATHS: ReadonlySet<string> = new Set([APP_DEVICE_POWER_PATH, APP_DEVICE_APP_OPEN_PATH, APP_DEVICE_SLEEP_PLAN_PATH, APP_DEVICE_UNLOCK_PATH]);
export type SleepPlan = Readonly<{ device_id: string; next_alarm_at: string | null; bedtime: Bedtime | null; observed_at: number }>;
type Answer = DeviceSignalReceiptV1 | Readonly<{ error: 'idempotency_conflict' | 'health_consent_required' }>;
export type DeviceSignals = Readonly<{
  power(body: unknown, digest: string): Answer | null;
  appOpen(body: unknown, digest: string): Answer | null;
  unlock(body: unknown, digest: string): Answer | null;
  sleepPlan(body: unknown, digest: string): Answer | null;
  // The phones' sleep plans, while the owner lets Waldo read their health; none otherwise.
  sleepPlans(): readonly SleepPlan[];
  // Health model use was withdrawn: what was kept goes.
  forgetSleepPlans(): void;
}>;

// `inbox` takes the wake window for the fact it appends; none means the usual merge window.
export const deviceSignals = (sql: SqlStorage, deps: Readonly<{ now: () => number; inbox?: (windowMs?: number) => Inbox; healthReadable: () => boolean }>): DeviceSignals => {
  sql.exec('CREATE TABLE IF NOT EXISTS device_signal_requests (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS device_app_opens (device_id TEXT PRIMARY KEY, observed_at INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS device_unlocks (device_id TEXT PRIMARY KEY, observed_at INTEGER NOT NULL)');
  sql.exec(`CREATE TABLE IF NOT EXISTS device_sleep_plans (device_id TEXT PRIMARY KEY, next_alarm_at TEXT, bedtime_start TEXT, bedtime_end TEXT,
    observed_at INTEGER NOT NULL)`);
  // A replay answers what the first call answered; the same id with another body is refused. Receipts are kept a day.
  const once = (requestId: string, digest: string, work: () => Answer): Answer => {
    sql.exec('DELETE FROM device_signal_requests WHERE at < ?', deps.now() - DAY_MS);
    const prior = sql.exec<{ digest: string; response: string }>('SELECT digest, response FROM device_signal_requests WHERE request_id = ?', requestId).toArray()[0];
    if (prior) return prior.digest === digest ? { ...JSON.parse(prior.response) as DeviceSignalReceiptV1, replayed: true } : { error: 'idempotency_conflict' };
    const answer = work();
    if (!('error' in answer)) sql.exec('INSERT INTO device_signal_requests (request_id, digest, response, at) VALUES (?, ?, ?, ?)', requestId, digest, JSON.stringify(answer), deps.now());
    return answer;
  };
  const receipt = (request_id: string, status: DeviceSignalReceiptV1['status']): DeviceSignalReceiptV1 => ({ request_id, replayed: false, status });
  // fence: loop backstop. One phone's signals of a kind within the window are one fact (a cost and loop backstop, not a judgment of
  // what an open means): true when this one falls inside it; otherwise it is the new mark.
  const coalesced = (table: 'device_app_opens' | 'device_unlocks', device: string, at: number, windowMs: number): boolean => {
    const last = sql.exec<{ observed_at: number }>(`SELECT observed_at FROM ${table} WHERE device_id = ?`, device).toArray()[0]?.observed_at;
    if (last !== undefined && Math.abs(at - last) < windowMs) return true;
    sql.exec(`INSERT INTO ${table} (device_id, observed_at) VALUES (?, ?) ON CONFLICT (device_id) DO UPDATE SET observed_at = excluded.observed_at`, device, at);
    return false;
  };
  const fact = (device: string, event: string, at: number, body: InboxFactInput['body'], windowMs?: number) =>
    deps.inbox?.(windowMs).append({ dedupe_key: inboxDedupeKey.app(device, event), occurred_at: at, body });
  return {
    power(raw, digest) {
      const body = devicePowerV1Schema.safeParse(raw);
      if (!body.success) return null;
      const { request_id, device_id, state, observed_at } = body.data;
      return once(request_id, digest, () => {
        fact(device_id, `power:${request_id}`, Date.parse(observed_at), { kind: 'device', device_id, event: state });
        return receipt(request_id, 'accepted');
      });
    },
    appOpen(raw, digest) {
      const body = deviceAppOpenV1Schema.safeParse(raw);
      if (!body.success) return null;
      const { request_id, device_id, screen, observed_at } = body.data;
      return once(request_id, digest, () => coalesced('device_app_opens', device_id, Date.parse(observed_at), APP_DEVICE_APP_OPEN_COALESCE_MS_V1) ? receipt(request_id, 'coalesced')
        : (fact(device_id, `open:${request_id}`, Date.parse(observed_at), { kind: 'app_open', device_id, ...(screen ? { screen } : {}) }, PRESENT_WAKE_MS), receipt(request_id, 'accepted')));
    },
    unlock(raw, digest) {
      const body = deviceUnlockV1Schema.safeParse(raw);
      if (!body.success) return null;
      const { request_id, device_id, locked_minutes, observed_at } = body.data;
      return once(request_id, digest, () => coalesced('device_unlocks', device_id, Date.parse(observed_at), APP_DEVICE_UNLOCK_COALESCE_MS_V1) ? receipt(request_id, 'coalesced')
        : (fact(device_id, `unlock:${request_id}`, Date.parse(observed_at), { kind: 'device', device_id, event: 'unlocked',
          ...(locked_minutes === undefined ? {} : { detail: `after ${locked_minutes} minutes locked` }) }, PRESENT_WAKE_MS), receipt(request_id, 'accepted')));
    },
    sleepPlan(raw, digest) {
      const body = deviceSleepPlanV1Schema.safeParse(raw);
      if (!body.success) return null;
      const { request_id, device_id, next_alarm_at, bedtime, observed_at } = body.data;
      if (!deps.healthReadable()) return { error: 'health_consent_required' };
      return once(request_id, digest, () => {
        const held = sql.exec<{ next_alarm_at: string | null; bedtime_start: string | null; bedtime_end: string | null }>(
          'SELECT next_alarm_at, bedtime_start, bedtime_end FROM device_sleep_plans WHERE device_id = ?', device_id).toArray()[0];
        const changed = !held || held.next_alarm_at !== next_alarm_at || held.bedtime_start !== (bedtime?.start ?? null) || held.bedtime_end !== (bedtime?.end ?? null);
        const at = Date.parse(observed_at);
        sql.exec(`INSERT INTO device_sleep_plans (device_id, next_alarm_at, bedtime_start, bedtime_end, observed_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (device_id) DO UPDATE SET next_alarm_at = excluded.next_alarm_at, bedtime_start = excluded.bedtime_start,
          bedtime_end = excluded.bedtime_end, observed_at = excluded.observed_at`, device_id, next_alarm_at, bedtime?.start ?? null, bedtime?.end ?? null, at);
        if (changed) fact(device_id, `sleep_plan:${request_id}`, at, { kind: 'device', device_id, event: 'sleep_plan_changed' });
        return receipt(request_id, 'accepted');
      });
    },
    sleepPlans() {
      if (!deps.healthReadable()) return [];
      return sql.exec<{ device_id: string; next_alarm_at: string | null; bedtime_start: string | null; bedtime_end: string | null; observed_at: number }>(
        'SELECT device_id, next_alarm_at, bedtime_start, bedtime_end, observed_at FROM device_sleep_plans ORDER BY device_id').toArray()
        .map(row => ({ device_id: row.device_id, next_alarm_at: row.next_alarm_at, bedtime: row.bedtime_start && row.bedtime_end ? { start: row.bedtime_start, end: row.bedtime_end } : null, observed_at: row.observed_at }));
    },
    forgetSleepPlans() { sql.exec('DELETE FROM device_sleep_plans'); },
  };
};

const answer = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
// The app's device-signal calls, forwarded to the owner object at their own paths. The caller has checked the session.
export const deviceSignalsRequest = async (request: Request, signals: DeviceSignals, transaction: <T>(work: () => T) => T): Promise<Response> => {
  const path = new URL(request.url).pathname;
  const handle = path === APP_DEVICE_POWER_PATH ? signals.power : path === APP_DEVICE_APP_OPEN_PATH ? signals.appOpen : path === APP_DEVICE_UNLOCK_PATH ? signals.unlock : path === APP_DEVICE_SLEEP_PLAN_PATH ? signals.sleepPlan : null;
  if (!handle) return answer({ error: 'invalid_request' }, 404);
  if (request.method !== 'POST') return answer({ error: 'invalid_request' }, 405);
  const text = await request.text();
  let value: unknown;
  try { value = JSON.parse(text); } catch { return answer({ error: 'invalid_request' }, 400); }
  const done = transaction(() => handle(value, md5Hex(text)));
  if (done === null) return answer({ error: 'invalid_request' }, 400);
  return 'error' in done ? answer(done, 409) : answer(done);
};

// The phone's language tag, sent beside its zone; kept as the phone's, overwritten. A value that is not a tag is not kept.
export const rememberPhoneLocale = (kv: Kv, locale: string): void => { if (deviceLocaleV1Schema.safeParse(locale).success) kv.put(LOCALE_KEY, locale); };
export const phoneLocale = (kv: Kv): string | null => kv.get<string>(LOCALE_KEY) ?? null;
