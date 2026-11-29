// Each owner's monthly spend ceiling in USD. Past it an owner turn degrades to the auxiliary model and paid tools are held.
// It is inert while WALDO_COST_LEDGER_SYNC is off, since nothing counts the month.
// The month's spend is counted by observability/cost-rollup.ts (DO KV, synced to Supabase's waldo.cost_ledger_daily).
// An invited owner's ceiling is OWNER_SPEND_CEILING_USD; an open sign-up owner's is identity/open-signup.ts's.
export const MONTHLY_SPEND_CEILING_USD = 25;

// A configured ceiling: a plain positive decimal amount, or undefined so the caller keeps its fallback.
export const positiveUsd = (raw: string | undefined): number | undefined => {
  const value = Number(raw);
  return /^[0-9]+(\.[0-9]+)?$/.test(raw ?? '') && value > 0 ? value : undefined;
};

// An invited owner's monthly ceiling, or MONTHLY_SPEND_CEILING_USD when the setting is unset or not a positive amount.
export const ownerCeilingUsd = (env: Readonly<{ OWNER_SPEND_CEILING_USD?: string }>): number =>
  positiveUsd(env.OWNER_SPEND_CEILING_USD) ?? MONTHLY_SPEND_CEILING_USD;

// The hard stop on work Waldo starts on its own (owner ruling, 28 November: 15 USD a person a month is the target, 50 the hard
// stop). It is a second line beside the ceiling above: past that one a run degrades to the cheap route; at this one Waldo's
// own runs do not start until the UTC month turns. The owner's own messages never pass through it.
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
  // count. A read that throws holds the work, as an unread month holds a worker at the degrade ceiling.
  monthUsd(at: number): number | undefined;
  now(): number;
  localDay(at: number): string;
  // The owner's activity log (the told-today record), keyed by the caller's id so a repeat writes nothing.
  told(entry: Readonly<{ id: string; at: number; surface: null; kind: 'declined'; text: string; reason: string }>): void;
  log(line: Readonly<{ trace: string; hop: 'spend_hard_stop'; ms: 0; ok: false; code: 'spend_hard_stop' | 'spend_unreadable'; detail: string }>): void;
  alert(line: Readonly<{ event: 'spend_hard_stop'; month: string; usd: number }>): void;
}>;

// Whether `work` (a schedule kind, 'loop_run' or 'waldo_task') must not start now. Each stop is logged; the owner's activity log
// hears it once a local day and the admin alert goes out once a UTC month.
export const spendStop = (deps: SpendStopDeps) => (work: string): boolean => {
  if (OWNERS_OWN.has(work)) return false;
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
  deps.told({ id: `spend-stop:${deps.localDay(at)}`, at, surface: null, kind: 'declined', ...SPEND_STOP_TOLD });
  if (deps.kv.get<string>(SPEND_STOP_ALERT_KEY) !== month) {
    deps.alert({ event: 'spend_hard_stop', month, usd: Math.round(usd * 100) / 100 });
    deps.kv.put(SPEND_STOP_ALERT_KEY, month);
  }
  return true;
};
export type SpendStop = ReturnType<typeof spendStop>;
