import { z } from 'zod';
import { appKnowsHealthDepartmentV1Schema } from '../../../contracts/src/app/screens';
import type { ClaimStore } from '../memory/claims';
import { setHealthBaseline } from '../memory/health-baselines';
import { numericHealthIn, numericHealthInValue } from '../scribe/sanitiser';
import type { JobBook } from '../tasks/jobs';
import { enqueueMachine, type MachineEnqueued, type MachineHandler } from '../tasks/machine';

// The first pass over the owner's health history: one worker on the main model, started once when the health history upload
// is done or skipped. It explores with query_health and get_health_baselines and proposes, per health department, a baseline in
// words, patterns and open questions, each with pointers to the queries it rests on and never a reading. The brain writes
// each valid proposal once as a claim in the body or mind area, with the worker's confidence in words.
export const HEALTH_INTAKE_KEY = 'machine:health_intake:first';
export const HEALTH_INTAKE_MAX_ROUNDS = 30;
export const HEALTH_INTAKE_DEADLINE_MS = 30 * 60_000;
export const HEALTH_INTAKE_PROPOSAL = 'propose_health_entry';
const PROPOSALS_MAX = 60;

const GOAL = [
  'Read the owner\'s health history for the first time, so Waldo knows their body and mind the way a good coach would after a long first conversation.',
  `Explore with query_health (aggregate by week, day of week or hour over the whole history; by day up to 400 days per call; compare two metrics with a lag) and get_health_baselines. Look across every health department the data covers, filing each finding under the one it belongs to: ${appKnowsHealthDepartmentV1Schema.options.join(', ')}.`,
  `For each department with data, propose with ${HEALTH_INTAKE_PROPOSAL}: a baseline in words (what is usual for them and how steady it is), patterns (trends, day-of-week rhythm, what moves with what and with what lag, anomalies and when they happened), and open questions worth asking the owner. Each proposal says how sure you are and why, and points at the queries it rests on.`,
  'Never write a number that is a reading: no values, ranges, averages or percentages of the owner\'s body. Say "lower than their usual", "rising since spring", "shorter on Sundays". Dates and day names are fine. A department with too little data gets an open question, not a guess.',
].join('\n');
const DONE = `Finish with your proposals (up to ${PROPOSALS_MAX}, the most telling first), each a ${HEALTH_INTAKE_PROPOSAL} with args {department, area, entry, text, confidence, confidence_reason, evidence}. findings may stay empty.`;

const evidenceSchema = z.strictObject({ ref: z.string().trim().min(1).max(256), label: z.string().trim().min(1).max(200) });
export const healthIntakeProposalSchema = z.strictObject({
  department: appKnowsHealthDepartmentV1Schema,
  area: z.enum(['body', 'mind']),
  entry: z.enum(['baseline', 'pattern', 'question']),
  text: z.string().trim().min(1).max(600),
  confidence: z.enum(['high', 'medium', 'low']),
  confidence_reason: z.string().trim().min(1).max(300),
  evidence: z.array(evidenceSchema).max(10).default([]),
});
const KIND = { pattern: 'pattern', question: 'followup' } as const;

export type HealthIntakeStart = MachineEnqueued | Readonly<{ code: 'started' | 'health_off' }>;
export type HealthIntakeDeps = Readonly<{
  book: JobBook; now(): number; surface: string; held: readonly string[];
  // Whether the owner's health model-use consent lets a model read their health now.
  readable(): boolean;
  // When the intake was written, once per owner; kept apart from the job row, which is trimmed once settled.
  started(): number | null; markStarted(at: number): void;
}>;

// Writes the intake once per owner. Synchronous, for the caller's transaction.
export const startHealthIntake = (deps: HealthIntakeDeps): HealthIntakeStart => {
  if (deps.started() !== null) return { code: 'started' };
  if (!deps.readable()) return { code: 'health_off' };
  const now = deps.now();
  const made = enqueueMachine(deps.book, {
    job: 'health_intake', scope: 'owner', key: HEALTH_INTAKE_KEY, surface: deps.surface, effort: 'deep',
    text: { title: 'Reading your health history', goal: GOAL, done_when: DONE },
    items: [{ ref: 'history', detail: 'the owner\'s whole health history on the health plane, read through query_health and get_health_baselines' }],
    now, deadlineAt: now + HEALTH_INTAKE_DEADLINE_MS, maxRounds: HEALTH_INTAKE_MAX_ROUNDS,
  }, deps.held);
  if (made.code === 'enqueued' || made.code === 'existing') deps.markStarted(now);
  return made;
};

// Whether the first report still waits on the intake: it was started and its job has not left the lane.
export const healthIntakePending = (book: Pick<JobBook, 'openMachine'>, started: number | null): boolean =>
  started !== null && book.openMachine('health_intake', 'owner') !== null;

export type HealthIntakeApplierDeps = Readonly<{ claims: ClaimStore; now(): number; transaction<T>(work: () => T): T }>;

// A baseline becomes its department's standing baseline (memory/health-baselines.ts), which an owner's own baseline outranks.
// Every other valid proposal becomes one inferred claim filed under its department, once: a text already held is not written
// again, and a proposal that names a reading (in its text, reason or a pointer's label) is dropped. With the owner's health
// memory off, nothing is kept.
export const healthIntakeApplier = (deps: HealthIntakeApplierDeps): MachineHandler => ({
  decidesOnEmpty: true,
  apply: async (_row, result, io) => {
    const at = new Date(deps.now()).toISOString();
    const proposals = result.proposals.filter(proposal => proposal.tool === HEALTH_INTAKE_PROPOSAL).slice(0, PROPOSALS_MAX)
      .flatMap(proposal => { const parsed = healthIntakeProposalSchema.safeParse(proposal.args); return parsed.success && !numericHealthInValue(parsed.data) ? [parsed.data] : []; });
    deps.transaction(() => {
      if (deps.claims.keepsHealth?.() === false) { io.settle(); return; }
      for (const entry of proposals.filter(proposal => proposal.entry === 'baseline'))
        setHealthBaseline(deps.claims, { department: entry.department, text: entry.text, confidence: entry.confidence, confidenceReason: entry.confidence_reason, evidence: entry.evidence, source: 'first read of the owner\'s health history' }, at);
      const held = new Set([...deps.claims.claims(), ...deps.claims.claims('promoted')].map(claim => claim.text));
      for (const entry of proposals.filter(proposal => proposal.entry !== 'baseline')) {
        const text = entry.text;
        if (held.has(text) || numericHealthIn(text)) continue;
        deps.claims.add({ kind: KIND[entry.entry as 'pattern' | 'question'], text, source: 'inferred', evidence: 'first read of the owner\'s health history', origin: 'health_intake', area: entry.area, department: entry.department,
          evidence_refs: entry.evidence.map(ref => ({ kind: 'health' as const, ref: ref.ref, label: ref.label })) }, at);
        const written = deps.claims.claims().find(claim => claim.text === text && claim.created_at === at);
        if (written) deps.claims.setConfidence(written.id, entry.confidence, entry.confidence_reason);
        held.add(text);
      }
      io.settle();
    });
    return 'skipped';
  },
});
