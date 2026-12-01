// The month's spend is counted by observability/cost-rollup.ts (DO KV, synced to Supabase's waldo.cost_ledger_daily); it is
// inert while WALDO_COST_LEDGER_SYNC is off, since nothing counts the month.

// The one spend line (owner rulings, 28 and 30 November: 15 USD a person a month is the target, 50 the hard stop). At it, work
// Waldo starts on its own does not start until the UTC month turns. Nothing degrades: the owner's own messages run on the
// main model with every tool, whatever the month has cost.
export const MONTHLY_HARD_STOP_USD = 50;
// Work the owner asked for runs on past it: their reminders and standing orders, a retried reply to their own message, and what
// reports or delivers work already done.
const OWNERS_OWN: ReadonlySet<string> = new Set(['reminder', 'standing_order', 'retry_turn', 'task_report', 'device_followup']);
// The UTC month the admin alert last went out for.
export const SPEND_STOP_ALERT_KEY = 'spend_stop_alerted_month_v1';
export const SPEND_STOP_TOLD = {
  text: 'Paused my own work for the rest of the month',
  reason: `this month's spend reached the ${MONTHLY_HARD_STOP_USD} USD limit; your own messages are still answered`,
} as const;

export type SpendStopDeps = Readonly<{
  kv: Pick<SyncKvStorage, 'get' | 'put'>;
  // This UTC month's spend, the cost ledger's cached total (cost-rollup.ts monthSpendUsd); undefined where this object keeps no
  // count. A read that throws holds the work.
  monthUsd(at: number): number | undefined;
  now(): number;
  // The owner's activity log (the told-today record), keyed by the caller's id so a repeat writes nothing.
  told(entry: Readonly<{ id: string; at: number; surface: null; kind: 'declined'; text: string; reason: string }>): void;
  log(line: Readonly<{ trace: string; hop: 'spend_hard_stop'; ms: 0; ok: false; code: 'spend_hard_stop' | 'spend_unreadable'; detail: string }>): void;
  alert(line: Readonly<{ event: 'spend_hard_stop'; month: string; usd: number }>): void;
  // The owner is on SPEND_UNLIMITED_OWNERS (spendUnlimited): never stopped. Spend is still counted and shown.
  unlimited?(): boolean;
}>;

// SPEND_UNLIMITED_OWNERS: a comma-separated list of directory owner ids (UUIDs) the stop never holds (owner ruling, 30
// November). Matched against the owner object's principal ref (prn_<uuid without hyphens>). A list with any entry that is not
// a UUID exempts nobody, so a typo never lifts the stop for everyone or for the wrong owner.
const OWNER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const spendUnlimited = (list: string | undefined, principalRef: string | undefined): boolean => {
  if (!list || !principalRef) return false;
  const ids = list.split(',').map(id => id.trim().toLowerCase());
  if (!ids.every(id => OWNER_ID.test(id))) return false;
  return ids.some(id => `prn_${id.replaceAll('-', '')}` === principalRef);
};

// Whether `work` (a schedule kind, 'loop_run' or 'waldo_task') must not start now. Each stop is logged; the owner's activity log
// hears it once and the admin alert goes out once, each a UTC month.
export const spendStop = (deps: SpendStopDeps) => (work: string): boolean => {
  if (OWNERS_OWN.has(work) || deps.unlimited?.()) return false;
  const at = deps.now(), month = new Date(at).toISOString().slice(0, 7);
  let usd: number | undefined;
  try {
    usd = deps.monthUsd(at);
  } catch {
    deps.log({ trace: `spend-stop:${month}`, hop: 'spend_hard_stop', ms: 0, ok: false, code: 'spend_unreadable', detail: work });
    return true;
  }
  if (usd === undefined || usd < MONTHLY_HARD_STOP_USD) return false;
  deps.log({ trace: `spend-stop:${month}`, hop: 'spend_hard_stop', ms: 0, ok: false, code: 'spend_hard_stop', detail: work });
  deps.told({ id: `spend-stop:${month}`, at, surface: null, kind: 'declined', ...SPEND_STOP_TOLD });
  if (deps.kv.get<string>(SPEND_STOP_ALERT_KEY) !== month) {
    deps.alert({ event: 'spend_hard_stop', month, usd: Math.round(usd * 100) / 100 });
    deps.kv.put(SPEND_STOP_ALERT_KEY, month);
  }
  return true;
};
export type SpendStop = ReturnType<typeof spendStop>;
