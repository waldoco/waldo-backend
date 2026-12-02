import type { Claim } from '../memory/claims';
import { SETUP_REF } from '../memory/node-sources';
import type { LoopJobs } from '../tasks/loop-jobs';

// The onboarding core set whose answers start the owner's first loop run (owner ruling, 29 Nov): the goal with its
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
export const FIRST_RUN_NOTE = "This is a first run for the owner: they just created their login, or started setup again from the beginning. Work toward the standing goal in your notes, read whatever is already connected as if you were new to them, revise what you hold, and decide what to say. Answers, connections and history arrive as facts on later runs.";

// The owner's login starts the first run at once; every later onboarding answer or batch wakes a run through the merge window.
// Nothing waits for answers or connections: the run reads what is there and asks about the rest. Safe to call on every arrival.
// rerun: the owner started setup again after finishing it. That arms a first run of its own (onboarding:first:<time>, so a
// finished one never blocks it), unless one is still waiting to run.
export const onboardingArrived = async (book: Pick<LoopJobs, 'get' | 'arm' | 'factsArrived' | 'armedWith'>, now: number, rerun = false): Promise<'first_run' | 'woke'> => {
  const first = book.get(FIRST_RUN_ID) === null ? FIRST_RUN_ID : rerun && book.armedWith(FIRST_RUN_ID).length === 0 ? `${FIRST_RUN_ID}:${now}` : null;
  if (first === null) { await book.factsArrived(); return 'woke'; }
  await book.arm({ id: first, kind: 'facts', due_at: now, note: FIRST_RUN_NOTE, set_by: 'baseline' });
  return 'first_run';
};
