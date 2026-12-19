import { consolidationDay, consolidationSides, NIGHTLY_CHUNK_CHARS, NIGHTLY_THROUGH_KEY, transcript, type Episode, type EpisodeIndex } from '../channels/episodes';
import type { JobBook, JobRow } from '../tasks/jobs';
import { taskBrief } from '../tasks/jobs';
import { enqueueMachine, type MachineEnqueued, type MachineHandler } from '../tasks/machine';
import type { OpenQuestion } from './memory-files-context';
import { applyClaimOps, CLAIM_OPS_SCHEMA, NIGHTLY_MEMORY_INSTRUCTION, nightlyInput, RETIRE_RULES, withoutHealthClaims, type ClaimStore } from './claims';

// The nightly memory pass, as a worker's job: what the day's conversation taught Waldo, read by a worker on the main model with
// reasoning and proposed as claim operations, which the brain applies once. The job holds only the turns' row refs; their
// words are read from the conversation index at each attempt and again at the apply, each time without the turns that carry
// a topic a forget still holds, so no transcript is stored with the job and a forget between the two still holds. The owner's
// side of the conversation, which grounds an entry as theirs, is rebuilt at the apply from those rows, never taken from what
// the worker returns. Every entry an operation names passes the proposal fence first (claims.proposalRefusal), so the owner's
// entries and stronger newer ones are left alone. The mark moves past the turns only once they are applied; a turn withheld (fence: forget)
// for a forget waits for the next pass.
export const MEMORY_PASS_PROPOSAL = 'propose_claim_ops';
// A question the day leaves that only the owner can answer, which the brain keeps in the open-questions file to ask when one fits.
export const OPEN_QUESTION_PROPOSAL = 'propose_open_question';
export const openQuestionsOf = (proposals: readonly Readonly<{ tool: string; args: unknown }>[]): OpenQuestion[] => proposals
  .filter(each => each.tool === OPEN_QUESTION_PROPOSAL).map(each => each.args as Partial<OpenQuestion> | null)
  .filter((each): each is OpenQuestion => typeof each?.question === 'string' && typeof each.why === 'string');
export const OPEN_QUESTION_GOAL = `If what you read leaves something small worth learning about the owner (their body, mind, routine or people) that only they can answer, also propose it: one ${OPEN_QUESTION_PROPOSAL} proposal per question, args { question, why }. Waldo keeps it and asks when it fits.`;
const DEADLINE_MS = 30 * 60_000;
const MAX_ROUNDS = 20;
const DAY_MS = 24 * 60 * 60_000;
const ROW = 'episode:';

type Kv = Pick<SyncKvStorage, 'get' | 'put'>;
const rowsOf = (episodes: Pick<EpisodeIndex, 'get'>, refs: readonly string[]): readonly Episode[] => refs.flatMap(ref => {
  const row = ref.startsWith(ROW) ? episodes.get(ref.slice(ROW.length)) : null;
  return row ? [{ ...row, row: Number(ref.slice(ROW.length)) }] : [];
});
const refsOf = (row: JobRow): readonly string[] => taskBrief(row).machine?.refs ?? [];

// The bound that stands in for a loop on a chunk no worker can digest. A night starts a job per chunk waiting, each with its
// own deadline and round budget; the owner's spend budget bounds the night like every worker Waldo starts. A chunk whose jobs ended MEMORY_PASS_CHUNK_ATTEMPTS times without an apply is skipped: the mark
// moves past it and the skip is reported, so no chunk is retried forever. An apply clears the attempt count.
export const MEMORY_PASS_CHUNK_ATTEMPTS = 3;
const RUNS_KEY = 'memory_pass_runs_v1';
type Runs = Readonly<{ through: number; attempts: number }>;

export type MemoryPassStartDeps = Readonly<{ book: JobBook; kv: Kv; episodes: Pick<EpisodeIndex, 'after'>; now: number; night: string; surface: string; held: readonly string[]; validity: boolean }>;
export type MemoryPassStart = MachineEnqueued | Readonly<{ code: 'quiet' }> | Readonly<{ code: 'skipped'; turns: number }>;
// The next chunk of conversation behind the mark, oldest first; 'quiet' when nothing is waiting.
export const startMemoryPass = (deps: MemoryPassStartDeps): MemoryPassStart => {
  const through = deps.kv.get<number>(NIGHTLY_THROUGH_KEY) ?? deps.now - DAY_MS;
  const rows = deps.episodes.after(through, NIGHTLY_CHUNK_CHARS).filter(row => row.row !== undefined);
  if (!consolidationDay(rows).length) return { code: 'quiet' };
  const runs = deps.kv.get<Runs>(RUNS_KEY);
  const attempts = runs?.through === through ? runs.attempts : 0;
  if (attempts >= MEMORY_PASS_CHUNK_ATTEMPTS) {
    deps.kv.put(NIGHTLY_THROUGH_KEY, rows.at(-1)!.at);
    deps.kv.put(RUNS_KEY, { through: rows.at(-1)!.at, attempts: 0 } satisfies Runs);
    return { code: 'skipped', turns: rows.length };
  }
  const goal = [...(deps.validity ? [NIGHTLY_MEMORY_INSTRUCTION, ...RETIRE_RULES] : [NIGHTLY_MEMORY_INSTRUCTION]),
    'The day\'s conversation and Waldo\'s memory are in the memory section of this brief; read more of the memory with read_memory.', OPEN_QUESTION_GOAL].join('\n');
  const made = enqueueMachine(deps.book, {
    // The night is in the key: an apply that cannot move the mark (its first turn held for a forget) leaves the chunk where it
    // was, and the next night's pass must be a new job, not the settled one.
    job: 'memory_pass', scope: 'owner', key: `machine:memory_pass:${through}:${deps.night}:${attempts}`, surface: deps.surface, effort: 'deep',
    text: { title: 'Learning from today', goal, done_when: `Finish with one ${MEMORY_PASS_PROPOSAL} proposal whose args are the claim operations, every list present (empty when nothing changes).` },
    items: rows.map(row => ({ ref: `${ROW}${row.row}`, detail: `a turn at ${new Date(row.at).toISOString()}` })),
    now: deps.now, deadlineAt: deps.now + DEADLINE_MS, maxRounds: MAX_ROUNDS,
  }, deps.held);
  if (made.code === 'enqueued') deps.kv.put(RUNS_KEY, { through, attempts: attempts + 1 } satisfies Runs);
  return made;
};

export type MemoryPassViewDeps = Readonly<{ episodes: Pick<EpisodeIndex, 'get'>; held(): (text: string) => boolean; timezone: string; visible(): ClaimStore; health: boolean }>;
// What the worker reads at each attempt: the turns its job names, minus those a forget holds, beside Waldo's memory.
export const memoryPassBrief = (deps: MemoryPassViewDeps, row: JobRow): string => {
  const held = deps.held();
  const day = consolidationDay(rowsOf(deps.episodes, refsOf(row))).filter(episode => !held(episode.text));
  return nightlyInput(deps.visible(), transcript(day, deps.timezone), deps.health);
};

const OPS_KEYS = Object.keys(CLAIM_OPS_SCHEMA.properties);
type Ops = Record<string, unknown>;
const list = (ops: Ops, key: string): unknown[] => Array.isArray(ops[key]) ? ops[key] as unknown[] : [];
// The ops without anything aimed at an entry the fence refuses.
const fenced = (ops: Ops, refused: (id: unknown) => boolean): Ops => ({
  ...ops,
  corrections: list(ops, 'corrections').filter(op => !refused((op as { old_id?: unknown })?.old_id)),
  retire: list(ops, 'retire').filter(op => !refused((op as { id?: unknown })?.id)),
  rewrite: list(ops, 'rewrite').filter(op => !refused((op as { id?: unknown })?.id)),
  merge: list(ops, 'merge').filter(op => !list(op as Ops, 'ids').some(refused)),
  confidence: list(ops, 'confidence').filter(op => !refused((op as { id?: unknown })?.id)),
  areas: list(ops, 'areas').filter(op => !refused((op as { id?: unknown })?.id)),
  dismiss: list(ops, 'dismiss').filter(id => !refused(id)),
  // A worker never forgets: forgetting is the owner's own act.
  forget_claims: [], forget_nodes: [], forget_topic: null,
});

export type MemoryPassApplierDeps = Readonly<{
  claims: ClaimStore; kv: Kv; episodes: Pick<EpisodeIndex, 'get' | 'after'>; held(): (text: string) => boolean;
  now(): number; transaction<T>(work: () => T): T; health(): boolean; validity: boolean;
  // After each apply: more is true while turns wait behind the mark (the caller starts the next chunk), false once the
  // backlog is read (the caller starts the join).
  after(more: boolean): void;
  log(detail: string, refused: readonly number[]): void;
  // Keeps the questions the worker proposed (memory-files-context addOpenQuestions); absent while memory files are off.
  openQuestions?(questions: readonly OpenQuestion[], outside: boolean): void;
}>;

export const memoryPassApplier = (deps: MemoryPassApplierDeps): MachineHandler => ({
  decidesOnEmpty: true,
  apply: async (row, result, io) => {
    const proposal = result.proposals.filter(each => each.tool === MEMORY_PASS_PROPOSAL).at(-1)?.args;
    const valid = proposal !== null && typeof proposal === 'object' && !Array.isArray(proposal) && Object.keys(proposal).every(key => OPS_KEYS.includes(key));
    const since = taskBrief(row).started_at;
    const refused: number[] = [];
    const outcome = deps.transaction(() => {
      const held = deps.held();
      // Turns already behind the mark were applied by an earlier pass over them: applying again would write them twice.
      const mark = deps.kv.get<number>(NIGHTLY_THROUGH_KEY) ?? -Infinity;
      const rows = rowsOf(deps.episodes, refsOf(row)).filter(episode => episode.at > mark);
      const day = consolidationDay(rows).filter(episode => !held(episode.text));
      let detail = 'no ops';
      if (valid && day.length) {
        const refuses = (id: unknown) => {
          if (!Number.isSafeInteger(id)) return false;
          const reason = deps.claims.proposalRefusal(id as number, 'medium', since);
          if (reason === 'owner_entry' || reason === 'stronger_newer_evidence') { refused.push(id as number); return true; }
          return false;
        };
        const raw = JSON.stringify(fenced(proposal as Ops, refuses));
        detail = applyClaimOps(deps.claims, deps.health() ? raw : withoutHealthClaims(raw), new Date(deps.now()).toISOString(), 'owner, the night\'s pass',
          undefined, consolidationSides(day), false, undefined, true, deps.validity);
      }
      // A question stands on its own: it is kept whether or not the claim operations came back valid. The pass reads the
      // owner's own conversation, so its lines are Waldo's.
      if (day.length) deps.openQuestions?.(openQuestionsOf(result.proposals), false);
      // The mark moves past the turns this job named, up to the first one withheld for a forget, which a later pass reads again. (fence: forget)
      const firstHeld = rows.findIndex(episode => held(episode.text));
      const last = (firstHeld < 0 ? rows : rows.slice(0, firstHeld)).at(-1)?.at;
      if (last !== undefined && last > mark) deps.kv.put(NIGHTLY_THROUGH_KEY, last);
      const runs = deps.kv.get<Runs>(RUNS_KEY);
      if (runs) deps.kv.put(RUNS_KEY, { ...runs, attempts: 0 } satisfies Runs);
      io.settle();
      return { detail, more: deps.episodes.after(deps.kv.get<number>(NIGHTLY_THROUGH_KEY) ?? -Infinity, 1).length > 0 };
    });
    deps.log(outcome.detail, refused);
    deps.after(outcome.more);
    return 'skipped';
  },
});
