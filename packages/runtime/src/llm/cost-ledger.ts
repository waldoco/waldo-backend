// The month's spend is counted by observability/cost-rollup.ts (DO KV, synced to Supabase's waldo.cost_ledger_daily); it is
// inert while WALDO_COST_LEDGER_SYNC is off, since nothing counts the month.

// The one spend line (owner rulings, 28 and 30 November, 15 December): at 50 USD this UTC month, the work Waldo starts on its
// own runs on the deploy's small model until the month turns, so it keeps waking, thinking and learning at a fraction of the
// cost. The owner's own messages and asks stay on the main model with every tool, whatever the month has cost.
export const MONTHLY_SPEND_LINE_USD = 50;
// Work the owner asked for stays on the main model past it: their reminders and standing orders, a retried reply to their own
// message, and what reports or delivers work already done.
const OWNERS_OWN: ReadonlySet<string> = new Set(['reminder', 'standing_order', 'retry_turn', 'task_report', 'device_followup']);
// The UTC month the owner's activity log, the log and the admin alert last heard of the crossing.
export const SPEND_LINE_TOLD_KEY = 'spend_line_told_month_v1';
export const SPEND_LINE_TOLD = `Moved my own work to the smaller model for the rest of the month: this month's spend reached ${MONTHLY_SPEND_LINE_USD} USD, and your own messages still run on the main model`;

export type SpendLineDeps = Readonly<{
  kv: Pick<SyncKvStorage, 'get' | 'put'>;
  // This UTC month's spend, the cost ledger's cached total (cost-rollup.ts monthSpendUsd); undefined where this object keeps no
  // count. A read that throws counts as past the line.
  monthUsd(at: number): number | undefined;
  now(): number;
  // The owner's activity log (the told-today record), keyed by the caller's id so a repeat writes nothing.
  told(entry: Readonly<{ id: string; at: number; surface: null; kind: 'did'; text: string }>): void;
  log(line: Readonly<{ trace: string; hop: 'spend_small_model'; ms: 0; ok: false; code: 'spend_small_model' | 'spend_unreadable'; detail: string }>): void;
  alert(line: Readonly<{ event: 'spend_small_model'; month: string; usd: number }>): void;
  // The owner is on SPEND_UNLIMITED_OWNERS (spendUnlimited): always the main model. Spend is still counted and shown.
  unlimited?(): boolean;
}>;

// SPEND_UNLIMITED_OWNERS: a comma-separated list of directory owner ids (UUIDs) the spend line never moves (owner ruling, 30
// November). `<id>@<YYYY-MM>` holds for that UTC month only. Matched against the owner object's principal ref (prn_<uuid without
// hyphens>). A list with any malformed entry exempts nobody, so a typo never lifts the line for everyone or for the wrong owner.
const EXEMPT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:@(\d{4}-(?:0[1-9]|1[0-2])))?$/;
export const spendUnlimited = (list: string | undefined, principalRef: string | undefined, now: number): boolean => {
  if (!list || !principalRef) return false;
  const entries = list.split(',').map(entry => EXEMPT.exec(entry.trim().toLowerCase())), current = new Date(now).toISOString().slice(0, 7);
  if (!entries.every(entry => entry !== null)) return false;
  return entries.some(([, id, month]) => `prn_${id!.replaceAll('-', '')}` === principalRef && (month === undefined || month === current));
};

// Whether `work` (an owner job kind, or 'waldo_task') runs on the small model now. The crossing is logged and told to the
// owner's activity log and the admin once a UTC month.
export const spendSmall = (deps: SpendLineDeps) => (work: string): boolean => {
  if (OWNERS_OWN.has(work) || deps.unlimited?.()) return false;
  const at = deps.now(), month = new Date(at).toISOString().slice(0, 7);
  let usd: number | undefined;
  try {
    usd = deps.monthUsd(at);
  } catch {
    deps.log({ trace: `spend-line:${month}`, hop: 'spend_small_model', ms: 0, ok: false, code: 'spend_unreadable', detail: work });
    return true;
  }
  if (usd === undefined || usd < MONTHLY_SPEND_LINE_USD) return false;
  if (deps.kv.get<string>(SPEND_LINE_TOLD_KEY) !== month) {
    deps.log({ trace: `spend-line:${month}`, hop: 'spend_small_model', ms: 0, ok: false, code: 'spend_small_model', detail: work });
    deps.told({ id: `spend-line:${month}`, at, surface: null, kind: 'did', text: SPEND_LINE_TOLD });
    deps.alert({ event: 'spend_small_model', month, usd: Math.round(usd * 100) / 100 });
    deps.kv.put(SPEND_LINE_TOLD_KEY, month);
  }
  return true;
};
export type SpendSmall = ReturnType<typeof spendSmall>;
