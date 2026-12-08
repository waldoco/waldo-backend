import type { EndRunArgs, RunTimer } from '@waldo/contracts';
import { readSafetyFlag } from '../conversation/safety-flag';
import type { CrisisKind } from '../delivery-gate/crisis-line';

// What a run decided, from the end_run call that closed it (schema-checked at dispatch). Code maps shape only; which
// end to choose is the model's. A run that closed without end_run is silent with that reason, never speech: words the model
// did not choose to send are not sent. The words are the call's message, never the loop's reply text, so receipts or anything
// else the host adds to a reply cannot displace the decision.
export type RunOutcome =
  | Readonly<{ outcome: 'speak'; safety?: CrisisKind }>
  | Readonly<{ outcome: 'act' }>
  | Readonly<{ outcome: 'defer'; until: string; note: string }>
  | Readonly<{ outcome: 'silent'; reason: string }>;
export type ReadOutcome = Readonly<{ outcome: RunOutcome; words: string; timers: readonly RunTimer[]; replies?: readonly string[] }>;

export const outcomeOfEnd = (end: EndRunArgs | null): ReadOutcome => {
  if (end === null) return { outcome: { outcome: 'silent', reason: 'the run ended without end_run' }, words: '', timers: [] };
  const timers = end.timers ?? [];
  if (end.message !== undefined) {
    // A flag line written into the message itself (the chat instruction's form) is read and taken off, like the field.
    const flagged = readSafetyFlag(end.message);
    const safety = end.safety ?? flagged.safety ?? undefined;
    return { outcome: { outcome: 'speak', ...(safety ? { safety } : {}) }, words: flagged.safety ? flagged.words.trim() : end.message, timers, ...(end.replies ? { replies: end.replies } : {}) };
  }
  if (end.outcome === 'follow_up') return { outcome: end.until ? { outcome: 'defer', until: end.until, note: end.reason } : { outcome: 'act' }, words: '', timers };
  return { outcome: { outcome: 'silent', reason: end.reason }, words: '', timers };
};
