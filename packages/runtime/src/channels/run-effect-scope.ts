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
}>;
export class ClosedRunError extends Error {
  constructor() { super('run is closed or expired'); }
}
// Outbound I/O never outlives the run that admitted it. Without a run, the ceiling alone bounds it.
export const effectSignal = (scope: RunEffectScope | undefined, ceilingMs: number): AbortSignal => {
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(ceilingMs, (scope?.deadline ?? Infinity) - Date.now())));
  return scope ? AbortSignal.any([scope.signal, timeout]) : timeout;
};
