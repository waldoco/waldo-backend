import { z } from 'zod';
import type { AdminOverview, ConsoleAuth } from '../identity/console-auth';
import { MONTHLY_SPEND_LINE_USD } from '../llm/cost-ledger';

export const ADMIN_SPEND_DAYS = 30;
export const ADMIN_COST_ROW_CAP = 5000;

const tally = z.number().int().nonnegative();
const dollars = z.number().nonnegative();
// What waldo.admin_cost_summary answers an admin: per owner per UTC day, model USD and counts only, never text.
// chat_usd, proactive_usd and worker_usd split usd by cost kind (the owner's chat, runs Waldo started, task workers); the rest
// is other work. Each is absent from a database without it.
export const adminCostSummarySchema = z.strictObject({
  rows: z.array(z.strictObject({ owner_id: z.uuid(), day: z.iso.date(), usd: dollars, calls: tally, input_tokens: tally, cached_tokens: tally,
    chat_usd: dollars.optional(), proactive_usd: dollars.optional(), worker_usd: dollars.optional() })).max(ADMIN_COST_ROW_CAP),
  truncated: z.boolean(),
  // Prompt-cache use and dollars per run kind over the window, across every owner: no owner id. Absent from a database without it,
  // and usd and cache_write_1h_tokens from one before they were kept.
  run_kinds: z.array(z.strictObject({ run_kind: z.enum(['chat', 'loop', 'worker', 'intake', 'other']), calls: tally, input_tokens: tally, cached_tokens: tally, cache_write_tokens: tally,
    cache_write_1h_tokens: tally.optional(), usd: dollars.optional() })).max(5).optional(),
});
export type AdminCostSummary = z.infer<typeof adminCostSummarySchema>;

type Totals = { usd: number; calls: number; input_tokens: number; cached_tokens: number; chat_usd: number; proactive_usd: number; worker_usd: number };
// Each owner's spend this UTC month against the per-person target and the hard ceiling (ruling 24): under, over_target, at_ceiling.
export const COST_TARGET_USD = 15;
export type CostStanding = 'under' | 'over_target' | 'at_ceiling';
export type AdminSpend = Readonly<{ days: number; owners: readonly Readonly<Totals & { owner_id: string; email: string | null; month_usd: number; standing: CostStanding }>[]; total: Readonly<Totals>; truncated: boolean;
  month: string; target_usd: number; ceiling_usd: number; cache_by_run_kind: readonly RunKindCache[] }>;
export type RunKindCache = Readonly<{ run_kind: string; calls: number; input_tokens: number; cached_tokens: number; cache_write_tokens: number; cache_write_1h_tokens: number; usd: number; hit_rate: number | null }>;
export type AdminSpendSection = AdminSpend | Readonly<{ error: 'unavailable' }>;

// The ledger keeps USD at 8 decimal places; summing floats must not invent digits past that.
const usd = (value: number) => Math.round(value * 1e8) / 1e8;
const add = (into: Totals, row: AdminCostSummary['rows'][number]) => {
  into.usd = usd(into.usd + row.usd); into.calls += row.calls; into.input_tokens += row.input_tokens; into.cached_tokens += row.cached_tokens;
  into.chat_usd = usd(into.chat_usd + (row.chat_usd ?? 0)); into.proactive_usd = usd(into.proactive_usd + (row.proactive_usd ?? 0)); into.worker_usd = usd(into.worker_usd + (row.worker_usd ?? 0));
};
const zero = (): Totals => ({ usd: 0, calls: 0, input_tokens: 0, cached_tokens: 0, chat_usd: 0, proactive_usd: 0, worker_usd: 0 });

// One line per owner over the window, every owner the overview lists included, then any owner the ledger names that the
// overview does not (email unknown); highest spend first, and a deployment total.
export const adminSpend = (overview: AdminOverview, summary: AdminCostSummary, now = Date.now(), ceilingUsd = MONTHLY_SPEND_LINE_USD): AdminSpend => {
  const month = new Date(now).toISOString().slice(0, 7), monthUsd = new Map<string, number>();
  const owners = new Map<string, Totals & { owner_id: string; email: string | null }>();
  for (const owner of overview.owners) if (owner.id) owners.set(owner.id, { owner_id: owner.id, email: owner.email, ...zero() });
  const total = zero();
  for (const row of summary.rows) {
    const owner = owners.get(row.owner_id) ?? { owner_id: row.owner_id, email: null, ...zero() };
    add(owner, row); add(total, row);
    if (row.day.startsWith(month)) monthUsd.set(row.owner_id, usd((monthUsd.get(row.owner_id) ?? 0) + row.usd));
    owners.set(row.owner_id, owner);
  }
  const standing = (spent: number): CostStanding => spent >= ceilingUsd ? 'at_ceiling' : spent > COST_TARGET_USD ? 'over_target' : 'under';
  return { days: ADMIN_SPEND_DAYS, owners: [...owners.values()].sort((a, b) => b.usd - a.usd).map(owner => {
    const spent = monthUsd.get(owner.owner_id) ?? 0;
    return { ...owner, month_usd: spent, standing: standing(spent) };
  }), total, truncated: summary.truncated, month, target_usd: COST_TARGET_USD, ceiling_usd: ceilingUsd,
    // input_tokens is the whole prompt for both providers (Anthropic's reads and writes are added back in; OpenAI's cached_tokens
    // is part of it), so the hit rate is cached over input.
    cache_by_run_kind: (summary.run_kinds ?? []).map(row => ({ ...row, cache_write_1h_tokens: row.cache_write_1h_tokens ?? 0, usd: row.usd ?? 0,
      hit_rate: row.input_tokens > 0 ? row.cached_tokens / row.input_tokens : null })) };
};

// Read after the overview admitted the caller as admin. A failed read is reported as unavailable, without its cause.
export const adminSpendFor = async (auth: ConsoleAuth, doName: string, overview: AdminOverview): Promise<AdminSpendSection> => {
  try {
    const summary = await auth.adminCostSummary(doName);
    return summary ? adminSpend(overview, summary) : { error: 'unavailable' };
  } catch {
    return { error: 'unavailable' };
  }
};
