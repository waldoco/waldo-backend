import type { Claim } from '../memory/claims';
import { SETUP_REF } from '../memory/node-sources';
import type { LoopJobs } from '../tasks/loop-jobs';

// ONE_LOOP: the onboarding core set whose answers start the owner's first loop run (owner ruling, 29 Nov): the goal with its
// date (the quest the goal became), what they want help with, their work rhythm, their training, and what breaks a day. Each
// answer is the setup answer written under its ref; the goal is the quest. Which setup ref carries which item is this table.
export const CORE_SETUP_REFS = {
  help: `${SETUP_REF}matters`,
  rhythm: `${SETUP_REF}day`,
  training: `${SETUP_REF}train`,
  breaks: `${SETUP_REF}slips`,
} as const;

export const coreSetAnswered = (claims: readonly Pick<Claim, 'source_ref' | 'status'>[], goal: string | null): boolean => {
  const answered = new Set(claims.filter(claim => claim.status === 'active' || claim.status === 'promoted').map(claim => claim.source_ref));
  return goal !== null && Object.values(CORE_SETUP_REFS).every(ref => answered.has(ref) || answered.has(`${ref}, health`));
};

export const FIRST_RUN_ID = 'onboarding:first';
export const FIRST_RUN_NOTE = "The owner answered onboarding's core set. This is their first run: read what they told you and every fact that has landed, start the map of their life (spots and the patterns between them), and decide what to say. Later onboarding batches arrive as facts on later runs.";

// Each onboarding answer or batch: before the core set is complete, nothing runs; the first complete set starts the first run
// now; after that, every batch wakes a run through the merge window. Safe to call on every answer.
export const onboardingArrived = async (book: Pick<LoopJobs, 'get' | 'arm' | 'factsArrived'>, claims: readonly Pick<Claim, 'source_ref' | 'status'>[], goal: string | null, now: number): Promise<'waiting' | 'first_run' | 'woke'> => {
  if (book.get(FIRST_RUN_ID) !== null) { await book.factsArrived(); return 'woke'; }
  if (!coreSetAnswered(claims, goal)) return 'waiting';
  await book.arm({ id: FIRST_RUN_ID, kind: 'facts', due_at: now, note: FIRST_RUN_NOTE, set_by: 'baseline' });
  return 'first_run';
};
