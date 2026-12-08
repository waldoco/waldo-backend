import type { LLMToolTurn, ReasoningEffort } from '@waldo/contracts';

// Runtime-owned capability. Never constructed from provider content or model arguments.
export type RunEffectScope = Readonly<{
  runId: string;
  attempt: string;
  deadline: number;
  signal: AbortSignal;
  // Admission of I/O only. This is not remote rollback or an effect receipt.
  admit(): void;
  // Check and local publication share one host synchronization boundary.
  commit<T>(work: () => T): T;
  // A loop run's inbox read past its page: every fact after `from` through `through` was read. The loop moves its cursor
  // over each read that joins what it already covered; other runs have no cursor and leave this out.
  readFacts?(from: number, through: number): void;
  // A loop run carrying on from its checkpoint (tasks/loop-checkpoint.ts): the tool turns it starts from, and whether the run it
  // carries on was flagged, so it starts flagged. Other runs leave it out.
  resume?: Readonly<{ turns: readonly LLMToolTurn[]; repeatable(name: string): boolean; flagged?: boolean }>;
  // A loop run's note that the model flagged stranger content in it (flag_stranger_content, a delegated child's included).
  flagged?(): void;
  // A loop run's record of each round it runs, kept as its checkpoint while a card it raised waits on the owner.
  ranTool?(round: Pick<LLMToolTurn, 'call' | 'output' | 'source_taint'> & Readonly<{ liveOnly?: boolean }>): void;
  // The effort Waldo set for this loop run (end_run timers op "effort"): its calls on the chat model ask for it. Left out, they
  // ask for what they would otherwise.
  effort?: ReasoningEffort;
  // A loop run's standing sections (prompt/run-context.ts runStandingText): they end its system prompt, ahead of the history.
  standing?: string;
}>;
export class ClosedRunError extends Error {
  constructor() { super('run is closed or expired'); }
}
// Outbound I/O never outlives the run that admitted it. Without a run, the ceiling alone bounds it.
export const effectSignal = (scope: RunEffectScope | undefined, ceilingMs: number): AbortSignal => {
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(ceilingMs, (scope?.deadline ?? Infinity) - Date.now())));
  return scope ? AbortSignal.any([scope.signal, timeout]) : timeout;
};
