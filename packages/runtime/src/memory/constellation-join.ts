import { joinLifeModelArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, type JoinLifeModelArgs, type ToolHandler } from '@waldo/contracts';
import { sha256Hex } from '../connectors/google';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { enqueueMachine, type MachineEnqueued, type MachineHandler } from '../tasks/machine';
import type { JobBook } from '../tasks/jobs';
import { applyPromotion, JOIN_INSTRUCTION, PROMOTION_SCHEMA, promotionInput, type ClaimStore, type PromotionEvidenceReceipt } from './claims';

// The join of spots into the owner's map, as a worker's judgment: a machine job on the main model with reasoning reads the
// spots beside the constellations already written (built fresh at each attempt, never stored with the job) and reads further
// with read_memory, then proposes the constellations, links and promotions. The brain applies the proposal once through
// applyPromotion, whose fences hold: a constellation rests on two or more eligible spots that exist; a wording the owner
// confirmed stays theirs; a pattern the owner took away is not built again on its spots; nothing numeric about the body, no
// forgotten words, the length limits; only the owner's repeated words are promoted. The night runs it, and so does the model
// through join_life_model whenever it judges a pattern has formed. A job is written only when what it would read changed
// since the last join, so a pass with nothing new spends no model call.
export const JOIN_PROPOSAL = 'propose_constellations';
const DEADLINE_MS = 30 * 60_000;
const MAX_ROUNDS = 20;

const GOAL = [
  JOIN_INSTRUCTION,
  'The spots and constellations are in the memory section of this brief; read any spot\'s evidence, or spots past the newest ones shown, with read_memory.',
].join('\n');
const DONE = `Finish with one ${JOIN_PROPOSAL} proposal whose args are {constellations, links, promoted} as described; empty lists when nothing should change.`;

export type JoinStartDeps = Readonly<{
  book: JobBook; now: number; surface: string; held: readonly string[];
  // The memory a join reads: every claim and node carrying no topic a forget still holds.
  visible: ClaimStore; setup?: string;
  // The digest of what the last join left; null before the first.
  last: string | null;
}>;
export const joinDigest = (visible: ClaimStore, setup?: string): Promise<string> => sha256Hex(promotionInput(visible, setup));

// 'unchanged' when the spots and constellations are as the last join left them.
export const startConstellationJoin = async (deps: JoinStartDeps): Promise<MachineEnqueued | Readonly<{ code: 'unchanged' | 'no_spots' }>> => {
  if (deps.visible.claims().length === 0) return { code: 'no_spots' };
  const digest = await joinDigest(deps.visible, deps.setup);
  if (digest === deps.last) return { code: 'unchanged' };
  return enqueueMachine(deps.book, {
    job: 'constellation_join', scope: 'owner', key: `machine:constellation_join:${digest.slice(0, 16)}`, surface: deps.surface, effort: 'deep',
    text: { title: 'Joining what I know into your map', goal: GOAL, done_when: DONE },
    items: [{ ref: 'life_model', detail: 'the owner\'s spots and constellations, shown in the memory section at each attempt' }],
    now: deps.now, deadlineAt: deps.now + DEADLINE_MS, maxRounds: MAX_ROUNDS,
  }, deps.held);
};

// What the join worker is shown at each attempt: today's join input, from the memory the forget barriers leave.
export const joinBrief = (visible: ClaimStore, setup?: string): string => promotionInput(visible, setup);

export type JoinApplierDeps = Readonly<{
  visible(): ClaimStore; setup?(): string | undefined; now(): number; transaction<T>(work: () => T): T;
  // The digest of what this join left, kept so an unchanged map starts no job.
  joined(digest: string): void;
  evidence?(receipt: PromotionEvidenceReceipt): void;
  log(detail: string): void;
}>;

const PLAN_KEYS = Object.keys(PROMOTION_SCHEMA.properties);
export const constellationJoinApplier = (deps: JoinApplierDeps): MachineHandler => ({
  decidesOnEmpty: true,
  apply: async (_row, result, io) => {
    const plan = result.proposals.filter(proposal => proposal.tool === JOIN_PROPOSAL).at(-1)?.args;
    const valid = plan !== null && typeof plan === 'object' && !Array.isArray(plan) && Object.keys(plan).every(key => PLAN_KEYS.includes(key));
    const detail = deps.transaction(() => {
      const out = valid ? applyPromotion(deps.visible(), JSON.stringify(plan), new Date(deps.now()).toISOString(), deps.evidence) : 'no plan';
      io.settle();
      return out;
    });
    deps.joined(await joinDigest(deps.visible(), deps.setup?.()));
    deps.log(detail);
    return 'skipped';
  },
});

// join_life_model: the model starts the join itself, mid-day or at the end of onboarding, instead of waiting for the night.
const allowlist = triggerTypeSchema.options.filter(trigger => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes('join_life_model'));
type JoinStarted = Readonly<{ started: true; job_id: string } | { started: false; reason: string }>;
export const joinLifeModelHandler = (start: () => Promise<MachineEnqueued | Readonly<{ code: string }>>): ToolHandler<JoinLifeModelArgs, JoinStarted, ToolDispatcherContext> => ({
  name: 'join_life_model',
  description: 'Join what Waldo knows into the owner\'s map now: a worker reads the spots beside the constellations and proposes new or revised ones, applied once. Call it when you see a pattern has formed (the end of onboarding, the same reading across a week); the night runs it too.',
  schema: joinLifeModelArgsSchema,
  trigger_allowlist: allowlist,
  autonomy_gated: false,
  mutates_state: true,
  async handle() {
    const made = await start();
    // unchanged: the map already reads these spots; no_spots: nothing to join; held_open_job: a join is already running.
    if ((made.code === 'enqueued' || made.code === 'existing') && 'job' in made) return { ok: true, data: { started: true, job_id: made.job.id }, source_taint: null };
    return { ok: true, data: { started: false, reason: made.code }, source_taint: null };
  },
});
