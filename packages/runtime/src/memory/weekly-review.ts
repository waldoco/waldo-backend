import { z } from 'zod';
import type { InventoryLine } from '../prompt/run-context';
import type { OwnerSkills } from '../skills/owner-skills';
import { taskBrief, type JobBook, type JobRow } from '../tasks/jobs';
import { enqueueMachine, type MachineEnqueued, type MachineHandler } from '../tasks/machine';
import { feedbackOn, type ToldRow, type OwnerAct } from '../output/told-today';
import type { ClaimStore } from './claims';
import type { OpenQuestion } from './memory-files-context';
import { OPEN_QUESTION_GOAL, openQuestionsOf } from './memory-pass';

// The weekly review: once a week a worker on the main model, with reasoning, reasons across every source the owner shares
// (health trends, calendar, mail, screen time, places, people, open loops, past conversations) beside what Waldo knows
// (read_memory), the week's feedback on Waldo's messages and Waldo's activity. It proposes to strengthen, revise, re-date or
// retire entries, to turn a repeated reaction into a preference or a skill note, and to write what it connected across sources.
// The brain applies each proposal once, through the store's own writers: the owner's entries are never changed (the proposal
// fence and correct/retire refuse them), and every revision keeps its history. What it concludes is the model's; code only
// fences. It is timed by a life_review row the model may move or skip (memory/review-timers.ts).
export const WEEKLY_REVIEW_PROPOSAL = 'propose_life_change';
export const WEEKLY_REVIEW_DAYS = 7;
export const WEEKLY_REVIEW_MAX_ROUNDS = 30;
const DAY_MS = 24 * 60 * 60_000;
const DEADLINE_MS = 30 * 60_000;

const GOAL = [
  'Once a week, step back and connect the dots across everything the owner shares with Waldo, the way a good chief of staff reviews the whole week on a Sunday.',
  'Read the life model with read_memory (by area, by search, or by ids such as c12). Then look across the sources listed under "What exists" below with the tools named there: health trends against the owner\'s usual, the calendar behind and ahead, mail, screen time, places, the people around them, open loops and past conversations. Read whatever you judge worth reading; read a whole week, paging long results. The data below is the week of feedback: each of Waldo\'s messages with what the owner did about it, and what Waldo did or chose not to do.',
  `Propose with ${WEEKLY_REVIEW_PROPOSAL}, one change per proposal: strengthen an entry the week bore out, revise one it contradicted, re-date one whose date moved, retire one that is no longer true, turn a reaction the owner repeated into a preference or a skill note, and connect: one pattern you found across sources, in words, naming the sources it links. Each says how sure you are and why, and points at the evidence (told ids, claim ids, the reads you made).`,
  OPEN_QUESTION_GOAL,
  'Leave the owner\'s own entries alone: they outrank anything Waldo infers. A connection says the pattern in words, with the numbers that make it clear; the synced series stay in the health plane, so point at them rather than copying them. Propose nothing the sources do not support; an empty list is a fine answer.',
].join('\n');
const DONE = `Finish with your proposals, the most telling first, each a ${WEEKLY_REVIEW_PROPOSAL} with args {op, id?, text?, on_date?, name?, summary?, body?, confidence, confidence_reason, evidence}. findings may say in words what you connected and what you checked.`;
// The run's own inventory of what exists, so the review starts where every run starts and fetches the rest.
const goalWith = (inventory: readonly InventoryLine[]) => inventory.length
  ? `${GOAL}\n\nWhat exists:\n${inventory.map(line => `- ${line.what}${line.count === null ? '' : ` (${line.count})`}: ${line.read_with}`).join('\n')}`
  : GOAL;

const confidence = z.enum(['high', 'medium', 'low']);
const evidence = z.array(z.strictObject({ ref: z.string().trim().min(1).max(256), label: z.string().trim().min(1).max(200) })).max(10).default([]);
const common = { confidence, confidence_reason: z.string().trim().min(1).max(300), evidence };
const entryId = z.int().positive();
const words = z.string().trim().min(1).max(600);
export const weeklyReviewProposalSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('strengthen'), id: entryId, ...common }),
  z.strictObject({ op: z.literal('revise'), id: entryId, text: words, ...common }),
  z.strictObject({ op: z.literal('redate'), id: entryId, on_date: z.iso.date(), ...common }),
  z.strictObject({ op: z.literal('retire'), id: entryId, ...common }),
  z.strictObject({ op: z.literal('preference'), text: words, ...common }),
  z.strictObject({ op: z.literal('connect'), text: words, ...common }),
  z.strictObject({ op: z.literal('skill_note'), name: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/), summary: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(4_000), ...common }),
]);
export type WeeklyReviewProposal = z.infer<typeof weeklyReviewProposalSchema>;

// The week as the worker's data, whole: every one of Waldo's messages with the owner's response to it, then what Waldo did or
// declined, each line as written (whitespace folded). The owner's spend budget bounds the review, not a count.
export const weeklyReviewItems = (rows: readonly ToldRow[], now: number, acts: readonly OwnerAct[], unseen?: ReadonlySet<string>) => {
  const iso = (at: number) => new Date(at).toISOString().slice(0, 16);
  const folded = (text: string) => text.replace(/\s+/g, ' ');
  const messages = feedbackOn(rows, now, acts, unseen).map(sent => {
    const response = [sent.reactions.length ? `reacted ${sent.reactions.join(' ')}` : '', sent.edits.length ? 'edited it' : '', sent.undone ? 'undid it' : '', sent.replied ? 'replied' : '', sent.ignored ? 'no response in 12 hours' : '', sent.unseen ? 'had not seen it 12 hours later (only in the app, no notification, app not opened)' : ''].filter(Boolean).join(', ');
    return { ref: `told:${sent.toldId}`, detail: `${iso(sent.at)} Waldo on ${sent.surface ?? 'no surface'}: ${folded(sent.text)} | owner: ${response || 'nothing yet'}` };
  });
  const declined = rows.filter(row => row.actor === 'waldo' && row.kind === 'declined')
    .map(row => ({ ref: `told:${row.id}`, detail: `${iso(row.at)} Waldo chose not to: ${folded(row.text)}${row.reason ? ` because ${folded(row.reason)}` : ''}` }));
  return [...messages, ...declined];
};

export type WeeklyReviewStartDeps = Readonly<{ book: JobBook; now: number; surface: string; held: readonly string[]; told: readonly ToldRow[]; acts: readonly OwnerAct[]; unseen?: ReadonlySet<string>; timezone?: string; inventory?: readonly InventoryLine[] }>;
// Writes this week's review job; one open at a time. Synchronous, for the caller's transaction.
export const startWeeklyReview = (deps: WeeklyReviewStartDeps): MachineEnqueued => enqueueMachine(deps.book, {
  job: 'weekly_review', scope: 'owner', key: `machine:weekly_review:${new Date(deps.now).toISOString().slice(0, 10)}`, surface: deps.surface, effort: 'deep',
  text: { title: 'Reviewing your week and what I know about you', goal: goalWith(deps.inventory ?? []), done_when: DONE },
  items: weeklyReviewItems(deps.told.filter(row => row.at > deps.now - WEEKLY_REVIEW_DAYS * DAY_MS), deps.now, deps.acts, deps.unseen),
  ...(deps.timezone ? { timezone: deps.timezone } : {}), now: deps.now, deadlineAt: deps.now + DEADLINE_MS, maxRounds: WEEKLY_REVIEW_MAX_ROUNDS,
}, deps.held);

export type WeeklyReviewRejection = Readonly<{ op: WeeklyReviewProposal['op']; id: number | null; reason: string }>;
export type WeeklyReviewApplierDeps = Readonly<{
  claims: ClaimStore; skills: Pick<OwnerSkills, 'load' | 'write'>; now(): number; transaction<T>(work: () => T): T;
  // The proposals the brain refused, on the job's own trace: op, entry id and reason, never the proposal's words.
  rejected(row: JobRow, rejections: readonly WeeklyReviewRejection[]): void;
  // Keeps the questions the review proposed for the owner (night-upkeep openQuestions); absent while memory files are off.
  openQuestions?(questions: readonly OpenQuestion[], outside: boolean): void;
}>;

const FENCED_AREAS = ['body', 'mind'];
export const weeklyReviewApplier = (deps: WeeklyReviewApplierDeps): MachineHandler => ({
  decidesOnEmpty: true,
  apply: async (row, result, io) => {
    const at = new Date(deps.now()).toISOString();
    const since = taskBrief(row).started_at;
    const proposals = result.proposals.filter(proposal => proposal.tool === WEEKLY_REVIEW_PROPOSAL)
      .flatMap(proposal => { const parsed = weeklyReviewProposalSchema.safeParse(proposal.args); return parsed.success ? [parsed.data] : []; });
    const rejections: WeeklyReviewRejection[] = [];
    deps.transaction(() => {
      // The review reads mail and other people's words, so what it proposes to ask is marked outside.
      deps.openQuestions?.(openQuestionsOf(result.proposals), true);
      const { claims } = deps;
      const keepsHealth = claims.keepsHealth?.() !== false;
      const live = () => [...claims.claims(), ...claims.claims('promoted')];
      const reject = (proposal: WeeklyReviewProposal, reason: string) => rejections.push({ op: proposal.op, id: 'id' in proposal ? proposal.id : null, reason });
      const why = (proposal: WeeklyReviewProposal) => `weekly review: ${proposal.confidence_reason}`;
      const refs = (proposal: WeeklyReviewProposal) => proposal.evidence.map(ref => ({ kind: 'chat' as const, ref: ref.ref, label: ref.label }));
      for (const proposal of proposals) {
        if (proposal.op === 'preference' || proposal.op === 'connect') {
          if (live().some(claim => claim.text === proposal.text)) { reject(proposal, 'already_held'); continue; }
          claims.add({ kind: proposal.op === 'connect' ? 'pattern' : 'preference', text: proposal.text, source: 'inferred', evidence: why(proposal), origin: 'weekly_review', evidence_refs: refs(proposal) }, at);
          const written = live().find(claim => claim.text === proposal.text && claim.created_at === at);
          if (written) claims.setConfidence(written.id, proposal.confidence, proposal.confidence_reason);
          continue;
        }
        if (proposal.op === 'skill_note') {
          const current = deps.skills.load(proposal.name);
          if (current && (current.body === proposal.body || current.proposal === proposal.body)) { reject(proposal, 'already_held'); continue; }
          const written = deps.skills.write(proposal.name, proposal.summary, proposal.body, 'waldo');
          if (!written.ok) reject(proposal, written.reason);
          continue;
        }
        const refusal = claims.proposalRefusal(proposal.id, proposal.confidence, since);
        if (refusal) { reject(proposal, refusal); continue; }
        const held = live().find(claim => claim.id === proposal.id)!;
        if (!keepsHealth && FENCED_AREAS.includes(held.area ?? '')) { reject(proposal, 'health_memory_off'); continue; }
        if (proposal.op === 'strengthen') {
          if (!claims.setConfidence(held.id, proposal.confidence, proposal.confidence_reason)) reject(proposal, 'unchanged');
        } else if (proposal.op === 'retire') {
          if (!claims.retire(held.id, at, 'waldo')) reject(proposal, 'unchanged');
        } else {
          const text = proposal.op === 'revise' ? proposal.text : held.text;
          if (proposal.op === 'redate' && held.on_date === proposal.on_date) { reject(proposal, 'unchanged'); continue; }
          const corrected = claims.correct(held.id, { kind: held.kind, text, source: 'inferred', evidence: why(proposal), origin: 'weekly_review', evidence_refs: refs(proposal),
            ...(proposal.op === 'redate' ? { on_date: proposal.on_date } : {}) }, at);
          if (!corrected) { reject(proposal, 'unchanged'); continue; }
          const next = live().find(claim => claim.supersedes_id === held.id);
          if (next) claims.setConfidence(next.id, proposal.confidence, proposal.confidence_reason);
        }
      }
      io.settle();
    });
    if (rejections.length) deps.rejected(row, rejections);
    return 'skipped';
  },
});
