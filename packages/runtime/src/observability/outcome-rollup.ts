import { md5Hex } from '../channels/md5';
import type { MessageOutcome } from '../output/message-outcomes';
import type { OutcomeRow } from '../tasks/one-loop';
import { toolActivity } from '../tools/records';

// What Waldo's own runs cost by how they ended and what they were about, and what came after each message they sent: per owner
// and UTC day, beside the cost ledger. waldo.outcome_metric_daily divides one by the other: spend per message the owner acted on.
// Counts and dollars only.
export type RunResult = 'sent' | 'silent' | 'held' | 'failed';
export const RUN_TOPICS = ['calendar', 'health', 'mail'] as const;
export type RunDay = { day: string; result: RunResult; topics: string; runs: number; usd: number };
export type MessageDay = { day: string; sent: number; answered: number; opened: number; nothing: number; waiting: number; unseen: number };

type Kv = Readonly<{ get<T>(key: string): T | undefined; put<T>(key: string, value: T): void }>;
type SignedCall = (fn: string, message: string, args: Record<string, string | number>) => Promise<unknown>;
export const RUN_DAYS_KEY = 'run_outcome_days';
const DAYS = 7, DAY_MS = 86_400_000;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
// The first moment of the oldest UTC day sent: every day sent is whole, so a later send can replace it.
export const outcomeWindowStart = (now: number): number => Date.parse(utcDay(now - (DAYS - 1) * DAY_MS));

// What a run was about: the facts it was shown and the tools it ran, in one fixed order; '' when neither was one of these.
export const runTopics = (row: Pick<OutcomeRow, 'fact_kinds'>, tools: readonly string[]): string => {
  const about = new Set<string>(tools.map(toolActivity));
  return RUN_TOPICS.filter(topic => (row.fact_kinds?.[topic] ?? 0) > 0 || about.has(topic)).join('+');
};
const resultOf = (outcome: OutcomeRow['outcome']): RunResult =>
  outcome === 'speak' ? 'sent' : outcome === 'failed' ? 'failed' : outcome === 'fenced' || outcome.startsWith('held_') ? 'held' : 'silent';

export const messageDays = (messages: readonly MessageOutcome[]): readonly MessageDay[] => {
  const days = new Map<string, MessageDay>();
  for (const { at, outcome, unseen } of messages) {
    const day = utcDay(at), counts = days.get(day) ?? { day, sent: 0, answered: 0, opened: 0, nothing: 0, waiting: 0, unseen: 0 };
    counts.sent += 1; counts[outcome] += 1; if (unseen) counts.unseen += 1;
    days.set(day, counts);
  }
  return [...days.values()];
};

// The owner object holds the counts and sends each day's whole totals, so a send that is lost or repeated is put right by the
// next one; there is no batch to retry. A failed send reaches onError and never the run.
export const outcomeRollup = ({ kv, call, doName, messages, onError }: Readonly<{
  kv: Kv; call: SignedCall | null; doName: string | null; messages: (since: number, now: number) => readonly MessageOutcome[]; onError: (error: unknown) => void;
}>) => ({
  async settled(row: OutcomeRow, tools: readonly string[], usd: number, now: number): Promise<void> {
    try {
      const since = outcomeWindowStart(now), day = utcDay(now), result = resultOf(row.outcome), topics = runTopics(row, tools);
      const kept = (kv.get<RunDay[]>(RUN_DAYS_KEY) ?? []).filter(entry => entry.day >= utcDay(since));
      const same = (entry: RunDay) => entry.day === day && entry.result === result && entry.topics === topics;
      const was = kept.find(same) ?? { day, result, topics, runs: 0, usd: 0 };
      const runs = [...kept.filter(entry => !same(entry)), { ...was, runs: was.runs + 1, usd: was.usd + usd }];
      kv.put(RUN_DAYS_KEY, runs);
      if (!call || !doName) return;
      const rows = JSON.stringify({ runs, messages: messageDays(messages(since, now)) });
      await call('outcome_days_set', `outcome.days.${doName}.${md5Hex(rows)}`, { p_do_name: doName, p_rows: rows });
    } catch (error) { onError(error); }
  },
});
