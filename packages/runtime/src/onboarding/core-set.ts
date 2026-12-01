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

type SetupClaim = Pick<Claim, 'source_ref' | 'status' | 'evidence'>;
const live = (claims: readonly SetupClaim[]) => claims.filter(claim => claim.status === 'active' || claim.status === 'promoted');
// The app asks when the owner trains only when they picked training as something they want help with (the matters answer's
// health part carries that pick, its evidence naming the picks). An owner who did not pick it has nothing to answer there.
const pickedTraining = (claims: readonly SetupClaim[]) =>
  live(claims).some(claim => claim.source_ref === `${CORE_SETUP_REFS.help}, health` && /(^|[:;]\s*)training(;|$)/.test(claim.evidence));

// The core items the owner has answered so far, in core order: the goal, then each setup item that holds a live answer.
// Training counts only for an owner who picked it, as coreSetAnswered reads it.
export const answeredCoreItems = (claims: readonly SetupClaim[], goal: string | null): readonly ('goal' | keyof typeof CORE_SETUP_REFS)[] => {
  const answered = new Set(live(claims).map(claim => claim.source_ref));
  return [...(goal !== null ? ['goal' as const] : []), ...(Object.entries(CORE_SETUP_REFS) as [keyof typeof CORE_SETUP_REFS, string][])
    .filter(([item, ref]) => (item !== 'training' || pickedTraining(claims)) && (answered.has(ref) || answered.has(`${ref}, health`))).map(([item]) => item)];
};

export const coreSetAnswered = (claims: readonly SetupClaim[], goal: string | null): boolean => {
  const answered = new Set(live(claims).map(claim => claim.source_ref));
  const needed = Object.entries(CORE_SETUP_REFS).filter(([item]) => item !== 'training' || pickedTraining(claims)).map(([, ref]) => ref);
  return goal !== null && needed.every(ref => answered.has(ref) || answered.has(`${ref}, health`));
};

export const FIRST_RUN_ID = 'onboarding:first';
export const FIRST_RUN_NOTE = "The owner answered onboarding's core set. This is their first run: read what they told you and every fact that has landed, start the map of their life (spots and the patterns between them), and decide what to say. Later onboarding batches arrive as facts on later runs.";

// Each onboarding answer or batch: before the core set is complete, nothing runs; the first complete set starts the first run
// now; after that, every batch wakes a run through the merge window. Reaching the end of onboarding (finished: setup done or
// the tour started) starts the first run whatever is missing: no dead end on partial answers (16 Nov ruling); the run reads
// which answers are there and may ask about the rest. Safe to call on every answer.
export const onboardingArrived = async (book: Pick<LoopJobs, 'get' | 'arm' | 'factsArrived'>, claims: readonly SetupClaim[], goal: string | null, now: number, finished = false): Promise<'waiting' | 'first_run' | 'woke'> => {
  if (book.get(FIRST_RUN_ID) !== null) { await book.factsArrived(); return 'woke'; }
  if (!finished && !coreSetAnswered(claims, goal)) return 'waiting';
  await book.arm({ id: FIRST_RUN_ID, kind: 'facts', due_at: now, note: FIRST_RUN_NOTE, set_by: 'baseline' });
  return 'first_run';
};
