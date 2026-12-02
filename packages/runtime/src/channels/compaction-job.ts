import type { OwnerContextCapability } from '../context-composer/owner-turn';
import { COMPACTION_BUDGET_MS } from '../llm/time-budget';
import type { TurnLogEntry } from './owner-turn-types';
import { ClosedRunError, type RunEffectScope } from './run-effect-scope';

export type CompactionRuntime = Readonly<{ ready: Promise<unknown>; compactChain(trace: string, chain: OwnerContextCapability, scope: RunEffectScope): Promise<void>; log(entry: TurnLogEntry): void }>;

// A chain's compaction job, after the turn that made it due: its own scope and deadline, the owner admitted again through
// what the surface admits with (the app's session, an iMessage binding), and any fence the surface puts on the scope.
// Anything that ends it early writes no summary, and the chain's next eligible turn asks again; one the alarm pass has no
// room for does nothing and says so.
export const compactionJob = async (input: Readonly<{
  runtime: CompactionRuntime; trace: string; abort: AbortController; alarmEnd?: number;
  commit: <T>(work: () => T) => T;
  fence?: (scope: RunEffectScope) => RunEffectScope;
  contextOf: (scope: RunEffectScope, started: number) => Promise<OwnerContextCapability>;
}>): Promise<'no_time' | undefined> => {
  const { runtime, trace, abort } = input;
  const started = Date.now(), deadline = started + COMPACTION_BUDGET_MS;
  if (input.alarmEnd !== undefined && input.alarmEnd < deadline) return 'no_time';
  const timer = setTimeout(() => abort.abort(), COMPACTION_BUDGET_MS);
  const admit = () => { if (abort.signal.aborted || Date.now() >= deadline) throw new ClosedRunError(); };
  const plain: RunEffectScope = { runId: trace, attempt: trace, deadline, signal: abort.signal, admit, commit: work => input.commit(() => { admit(); return work(); }) };
  const scope = input.fence ? input.fence(plain) : plain;
  try {
    await runtime.ready;
    await runtime.compactChain(trace, await input.contextOf(scope, started), scope);
  } catch (error) { runtime.log({ trace, hop: 'compaction', ms: Date.now() - started, ok: false, code: error instanceof ClosedRunError ? 'closed' : 'unavailable' }); }
  finally { clearTimeout(timer); abort.abort(); }
  return undefined;
};
