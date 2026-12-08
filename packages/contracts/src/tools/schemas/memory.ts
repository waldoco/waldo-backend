import { z } from 'zod';
import { lifeAreaSchema } from '../../memory/area';
import { appKnowsHealthDepartmentV1Schema } from '../../app/screens';
import { importSourceSchema } from './imports';
import { claimOnDateSchema, personLinkSchema } from '../../memory/people';

// A claim id as a bare number, as the model reads it at the head of a pinned or recalled memory line (c12), or as that number
// written as text ("12").
const claimIdSchema = z.union([z.int().positive(), z.string().regex(/^c?[1-9][0-9]{0,15}$/).transform(id => Number(id.replace(/^c/, ''))).pipe(z.int().positive())]);
export const memoryClaimKindSchema = z.enum(['fact', 'preference', 'routine', 'goal', 'followup', 'health', 'event', 'pattern', 'observation']);
export const rememberArgsSchema = z.strictObject({
  kind: memoryClaimKindSchema,
  text: z.string().trim().min(1),
  evidence_quote: z.string().min(1),
  replaces_id: claimIdSchema.optional(),
  // The active claim this one corrects, by its text as memory shows it, when the id is not to hand. One of the two, not both.
  replaces_text: z.string().trim().min(1).max(500).optional(),
  aliases: z.array(z.string().trim().min(1)).max(5).optional(),
  area: lifeAreaSchema.optional(),
  // Who the claim is about or names, so the people it concerns are one person each across memory.
  people: z.array(personLinkSchema).min(1).optional(),
  // The day the claim is about when it comes round again or is fixed: a birthday, an anniversary, a due date.
  on_date: claimOnDateSchema.optional(),
});
export type RememberArgs = z.infer<typeof rememberArgsSchema>;
// One department's standing baseline in words: what is usual for the owner and how steady it is. It is Waldo's read, revised
// as evidence changes; an owner's own baseline stands. Never a reading.
export const setHealthBaselineArgsSchema = z.strictObject({
  department: appKnowsHealthDepartmentV1Schema,
  text: z.string().trim().min(1).max(600),
  confidence: z.enum(['high', 'medium', 'low']),
  confidence_reason: z.string().trim().min(1).max(300),
  evidence: z.array(z.strictObject({ ref: z.string().trim().min(1).max(256), label: z.string().trim().min(1).max(200) })).max(10).default([]),
});
export type SetHealthBaselineArgs = z.infer<typeof setHealthBaselineArgsSchema>;
export const forgetMemoryArgsSchema = z.strictObject({
  claim_ids: z.array(claimIdSchema).min(1).optional(),
  topic: z.string().trim().min(1).optional(),
  source: z.strictObject({ message_ref: z.string().min(1), start: z.int().nonnegative(), end: z.int().positive() }).refine(span => span.end > span.start, 'end must follow start').optional(),
  // Every claim brought in from that assistant's export, whether or not the owner has confirmed it since.
  import_source: importSourceSchema.optional(),
  // One person and everything memory holds about them: their claims, their name and the addresses Waldo knew them by.
  person: z.int().positive().optional(),
  // The plan a first call returned, to run on the owner's yes in a later message of their own; given alone.
  plan_id: z.string().regex(/^fp_[0-9a-f]{16}$/).optional(),
  scope_note: z.string().trim().min(1),
}).refine(args => args.claim_ids !== undefined || args.topic !== undefined || args.source !== undefined || args.import_source !== undefined || args.person !== undefined || args.plan_id !== undefined, 'a forget selector is required')
  .refine(args => args.plan_id === undefined || (args.claim_ids === undefined && args.topic === undefined && args.source === undefined && args.import_source === undefined && args.person === undefined), 'plan_id is given alone');
export type ForgetMemoryArgs = z.infer<typeof forgetMemoryArgsSchema>;

// join_life_model: the model starts the join of spots into constellations whenever it judges a pattern has formed (the end of
// onboarding, a week of the same reading). A worker proposes; the brain applies the proposal once.
export const joinLifeModelArgsSchema = z.strictObject({
  reason: z.string().trim().min(1).max(200).describe('What pattern you think has formed, in a few words.'),
});
export type JoinLifeModelArgs = z.infer<typeof joinLifeModelArgsSchema>;
