import type { CostKind } from '@waldo/contracts';
import { md5Hex } from '../channels/md5';
import type { RunEndReport } from '../channels/owner-turn';
import type { TurnLogEntry } from '../channels/owner-turn-types';
import type { OutcomeRow } from '../tasks/one-loop';
import { modelCost, uncachedInput } from '../llm/pricing';

// One owner's spend for one UTC day, cost kind and model, as waldo.cost_ledger_daily stores it.
// model is '' for spend that is not a model call (sandbox or browser time, broker calls).
// broker_calls has no producer yet; the column exists so the rollup shape does not change when one lands.
// run_kind: which kind of run spent it, a closed label (chat, loop, worker, intake, other) read off the trace, so the cache hit
// rate can be read per run kind with no owner or trace id in the label. A reminder the owner set fires as a run Waldo starts.
export const RUN_KINDS = ['chat', 'loop', 'worker', 'intake', 'other'] as const;
export type RunKind = typeof RUN_KINDS[number];
export const runKindOf = (trace: string): RunKind =>
  trace.startsWith('loop_') || trace.startsWith('reminder:') ? 'loop'
  : trace.startsWith('task:') ? 'worker'
  : trace.startsWith('intake') ? 'intake'
  : /^[a-z]{1,16}-\d+(?:-reply)?$/.test(trace) ? 'chat'
  : 'other';
// The ledger's cost kind: a hop's own cost_kind, else 'proactive' for a run Waldo started (a loop run), else 'turn', the owner's
// chat. The same label rides the model_served line, so the ledger and the log split a day the same way.
export type LedgerKind = CostKind | 'proactive';
export const ledgerKindOf = (entry: Pick<TurnLogEntry, 'trace' | 'cost_kind'>): LedgerKind =>
  entry.cost_kind ?? (runKindOf(entry.trace) === 'loop' ? 'proactive' : 'turn');
// cache_write_1h is the one-hour share of cache_write, so per-kind dollars can be checked against the provider's bill.
export type CostRollupRow = {
  day: string; kind: LedgerKind; model: string; run_kind?: RunKind;
  calls: number; input: number; output: number; cached: number; cache_write: number; cache_write_1h: number; web_searches: number;
  browser_ms: number; sandbox_ms: number; broker_calls: number; usd: number;
};

type Kv = Readonly<{ get<T>(key: string): T | undefined; put<T>(key: string, value: T): void; delete(key: string): boolean }>;
type SignedCall = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;
// open: deltas not yet sent. sending: the batch on the wire, resent under the same id until the database answers,
// so a reply lost after the commit replays as a no-op instead of counting twice.
type Pending = { open: CostRollupRow[]; sending?: { id: string; rows: CostRollupRow[]; attempts: number } };

export const COST_ROLLUP_KEY = 'cost_rollup_pending';
// This owner's spend in the current UTC month, kept beside the deltas so a turn can read it without a database call.
// It counts every delta recorded while the ledger is on, sent or not.
export const COST_MONTH_KEY = 'cost_month_usd';
type MonthSpend = { month: string; usd: number };
const utcMonth = (at: number) => new Date(at).toISOString().slice(0, 7);
export const COST_ROLLUP_MAX_ATTEMPTS = 20;

// One flush in flight per DO storage, shared by every channel runtime the DO builds over it.
const flights = new WeakMap<Kv, Promise<void>>();

export const costRollupEnabled = (env: Readonly<{ WALDO_COST_LEDGER_SYNC?: string }>): boolean => env.WALDO_COST_LEDGER_SYNC === 'on';

export const costRollupDelta = (entry: TurnLogEntry, at: number): CostRollupRow | null => {
  const day = new Date(at).toISOString().slice(0, 10);
  const { usage } = entry;
  const browserMs = entry.browser_ms ?? 0;
  const sandboxMs = entry.sandbox_ms ?? 0;
  if (!usage && browserMs <= 0 && sandboxMs <= 0) return null;
  return {
    day, kind: ledgerKindOf(entry), model: usage?.model ?? '', run_kind: runKindOf(entry.trace),
    calls: usage ? 1 : 0, input: usage?.input ?? 0, output: usage?.output ?? 0, cached: usage?.cached ?? 0, cache_write: usage?.cache_write ?? 0,
    cache_write_1h: Math.min(usage?.cache_write_1h ?? 0, usage?.cache_write ?? 0),
    web_searches: usage?.web_searches ?? 0, browser_ms: browserMs, sandbox_ms: sandboxMs, broker_calls: 0,
    usd: usage ? modelCost(usage)?.total ?? 0 : 0,
  };
};

// One line per model call that answered, for the Worker log: who served it, for which run, its tokens and cost, and whether the
// route left its first provider or model (a same-model retry is not a fallback). No text, and no owner identity but the owner
// object's name. A failed call, a billed failed attempt and the template floor are not served calls. The trace joins a loop
// run's loop_run_start line, which names what started it (facts, beat, timer, baseline). input is the whole prompt: cached,
// both cache writes and uncached add up to it. purpose is what the call was for (the reply, the note pass, a compaction), so a
// run's side calls can be told from its replies.
export const modelServedLine = (entry: TurnLogEntry) => {
  if (!entry.ok || !entry.usage || !entry.hop.startsWith('llm_') || entry.hop.endsWith('_attempt')) return null;
  const run = runKindOf(entry.trace), { usage } = entry;
  const written = usage.cache_write ?? 0, hour = Math.min(usage.cache_write_1h ?? 0, written);
  return {
    event: 'model_served' as const, owner: entry.owner, trace: entry.trace, provider: entry.provider, model: usage.model,
    role: run === 'chat' ? 'reply' : run, purpose: entry.hop.slice('llm_'.length), cost_kind: ledgerKindOf(entry), input: usage.input,
    uncached: uncachedInput({ input: usage.input, cached: usage.cached, cache_write: written }), output: usage.output, cached: usage.cached,
    cache_write: written, cache_write_5m: written - hour, cache_write_1h: hour, usd: modelCost(usage)?.total ?? 0, fallback: entry.fallback_fired === true,
  };
};

// One line per loop run when it settles: what started it, the kinds of facts it read, how it ended, the tools it ran (names and
// counts, never arguments or output) and its reply calls' tokens and cost. first_* is the run's first call: with a byte-stable
// head it reads the head back and writes only this run's own context, so a large first write means the cached head moved.
// Health values, model text and owner words never reach it.
export const runCostLine = (row: OutcomeRow, end: RunEndReport | null, doName: string | null) => {
  const spend = end?.spend, tools: Record<string, number> = {};
  for (const tool of end?.tools ?? []) tools[tool] = (tools[tool] ?? 0) + 1;
  const written = spend?.cache_write ?? 0, hour = spend?.cache_write_1h ?? 0;
  return {
    event: 'run_cost' as const, trace: row.trace, do_name: doName, trigger: row.trigger ?? null, outcome: row.outcome, facts: row.facts,
    fact_kinds: row.fact_kinds ?? {}, tool_calls: end?.tools.length ?? 0, tools, model: spend?.model ?? null, calls: spend?.calls ?? 0,
    input: spend?.input ?? 0, cached: spend?.cached ?? 0, cache_write: written, cache_write_5m: written - hour, cache_write_1h: hour,
    uncached: spend ? uncachedInput({ input: spend.input, cached: spend.cached, cache_write: written }) : 0, output: spend?.output ?? 0, usd: spend?.usd ?? null,
    max_input: spend?.max_input ?? 0, first_input: spend?.first.input ?? 0, first_cached: spend?.first.cached ?? 0, first_cache_write: spend?.first.cache_write ?? 0,
  };
};

const SUMMED = ['calls', 'input', 'output', 'cached', 'cache_write', 'cache_write_1h', 'web_searches', 'browser_ms', 'sandbox_ms', 'broker_calls', 'usd'] as const;
const sameBucket = (a: CostRollupRow, b: CostRollupRow) => a.day === b.day && a.kind === b.kind && a.model === b.model
  // A row an earlier DO version left pending has no run_kind; it joins the bucket it would have joined before.
  && (a.run_kind === undefined || b.run_kind === undefined || a.run_kind === b.run_kind);

const merge = (rows: readonly CostRollupRow[], delta: CostRollupRow): CostRollupRow[] => {
  const index = rows.findIndex((row) => sameBucket(row, delta));
  if (index < 0) return [...rows, delta];
  const summed = { ...rows[index]! };
  // A row an earlier DO version left pending has no cache_write or cache_write_1h.
  for (const field of SUMMED) summed[field] = (summed[field] ?? 0) + delta[field];
  return rows.map((row, i) => (i === index ? summed : row));
};

// Write-behind of per-day spend to Supabase. record() is synchronous storage only; flush() is the one network
// path, runs one request at a time, and reports failures to onError instead of throwing, so a turn never waits on
// or fails because of the ledger. Deltas survive eviction in the DO's KV until the database has them.
export const costRollup = ({ kv, call, doName, newId, onError }: Readonly<{
  kv: Kv; call: SignedCall | null; doName: string | null; newId: () => string; onError?: (error: unknown) => void;
}>) => {
  const linked = call !== null && !!doName;
  // What each run has spent so far, its side calls included, until the run settles and takes it.
  const byTrace = new Map<string, number>();
  const read = (): Pending => kv.get<Pending>(COST_ROLLUP_KEY) ?? { open: [] };
  const write = (pending: Pending) => {
    if (pending.open.length === 0 && !pending.sending) kv.delete(COST_ROLLUP_KEY);
    else kv.put(COST_ROLLUP_KEY, pending);
  };

  // 'sent' means there may be more to send; 'idle' means nothing is pending; 'failed' stops this flush.
  const sendOnce = async (): Promise<'sent' | 'idle' | 'failed'> => {
    let pending = read();
    if (!pending.sending) {
      if (pending.open.length === 0) return 'idle';
      pending = { open: [], sending: { id: newId(), rows: pending.open, attempts: 0 } };
      write(pending);
    }
    const batch = pending.sending!;
    const rows = JSON.stringify(batch.rows);
    try {
      await call!('cost_ledger_add', `cost.add.${doName}.${batch.id}.${md5Hex(rows)}`, { p_do_name: doName!, p_batch: batch.id, p_rows: rows });
      const { sending: _sent, ...rest } = read();
      write(rest);
      return 'sent';
    } catch (error) {
      const attempts = batch.attempts + 1;
      const current = read();
      if (attempts >= COST_ROLLUP_MAX_ATTEMPTS) {
        const { sending: _dropped, ...rest } = current;
        write(rest);
        onError?.(new Error(`cost ledger batch ${batch.id} dropped after ${attempts} attempts: ${String(error)}`));
      } else {
        write({ ...current, sending: { ...batch, attempts } });
        onError?.(error);
      }
      return 'failed';
    }
  };

  const addToMonth = (usd: number, at: number) => {
    if (usd <= 0) return;
    const month = utcMonth(at), current = kv.get<MonthSpend>(COST_MONTH_KEY);
    kv.put<MonthSpend>(COST_MONTH_KEY, { month, usd: (current?.month === month ? current.usd : 0) + usd });
  };

  return {
    record(entry: TurnLogEntry, at: number): boolean {
      const delta = costRollupDelta(entry, at);
      if (!delta) return false;
      try {
        addToMonth(delta.usd, at);
        const spent = byTrace.get(entry.trace) ?? 0;
        byTrace.delete(entry.trace);
        byTrace.set(entry.trace, spent + delta.usd);
        if (byTrace.size > 64) byTrace.delete(byTrace.keys().next().value!);
        if (!linked) return false;
        const pending = read();
        write({ ...pending, open: merge(pending.open, delta) });
        return true;
      } catch (error) {
        onError?.(error);
        return false;
      }
    },
    // USD this trace has spent since it was last taken.
    takeTrace(trace: string): number {
      const usd = byTrace.get(trace) ?? 0;
      byTrace.delete(trace);
      return usd;
    },
    // USD recorded this UTC month. A month with nothing recorded reads 0.
    monthSpendUsd(at: number): number {
      const current = kv.get<MonthSpend>(COST_MONTH_KEY);
      return current?.month === utcMonth(at) ? current.usd : 0;
    },
    flush(): Promise<void> {
      if (!linked) return Promise.resolve();
      const inFlight = flights.get(kv);
      if (inFlight) return inFlight;
      const running = (async () => {
        try {
          while (await sendOnce() === 'sent');
        } catch (error) {
          onError?.(error);
        } finally {
          flights.delete(kv);
        }
      })();
      flights.set(kv, running);
      return running;
    },
  };
};

export type CostRollup = ReturnType<typeof costRollup>;
