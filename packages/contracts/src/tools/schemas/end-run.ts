import { z } from 'zod';
import { QUICK_REPLY_LABEL_MAX_CHARS } from '../../app/parts';
import { OFFER_REPLIES_MAX_CHOICES } from './offer-replies';
import { reasoningEffortSchema } from '../../model/roster';

// end_run: how a run Waldo started (a timed or event run of the loop, a reminder or check-back, a day card, an update, a
// finished task's result) ends, as the model chooses it. send and ask_owner carry the words the owner gets; nothing_to_send and
// follow_up send nothing now. A follow-up either runs again at `until` (owner's local time) with the reason as its note, or
// rests on a reminder or loop set before the run ends. timers set follow-ups, move or skip the day's runs, or set the heartbeat's rhythm, the spacing of facts runs, the mail that waits for the next run and the effort of the runs Waldo starts (one timer's run may carry its own); safety marks words
// for someone who may act on thoughts of self-harm or be in a medical emergency, and delivery adds their country's number. The
// reason is for the run's own record; the owner never sees it. Which end fits is the model's call; the host bounds only the shape.
export const RUN_END_OUTCOMES = ['send', 'ask_owner', 'nothing_to_send', 'follow_up'] as const;
export const runEndOutcomeSchema = z.enum(RUN_END_OUTCOMES);
export type RunEndOutcome = z.infer<typeof runEndOutcomeSchema>;
// Room for any reason or note a run writes; a reason over the cap costs the run a model round to retry.
export const END_RUN_REASON_MAX_CHARS = 2_000;
export const END_RUN_MESSAGE_MAX_CHARS = 8_000;
export const END_RUN_TIMERS_MAX = 10;

const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const note = z.string().trim().min(1).max(END_RUN_REASON_MAX_CHARS);
// The heartbeat's rhythm: minutes between looks in the owner's day and outside it, from the shortest timer to a week.
export const RHYTHM_MIN_MINUTES = 5;
export const RHYTHM_MAX_MINUTES = 7 * 24 * 60;
const minutes = z.number().int().min(RHYTHM_MIN_MINUTES).max(RHYTHM_MAX_MINUTES);
// How long new facts wait after a run before the next one reads them together, in whole minutes; 0 wakes on the next fact.
// The ceiling (a century) only keeps the due time a whole number the schedule table holds; it is not a limit on Waldo's choice.
export const FACTS_SPACING_MAX_MINUTES = 100 * 365 * 24 * 60;
// Mail that waits for the next run instead of waking one: Gmail labels (an inbox tab such as CATEGORY_PROMOTIONS, or a label of
// the owner's) and senders (an address, or "@domain" for all of a domain), chosen by the model. Each set replaces the last; empty
// lists clear it. A label never holds back a sender among the owner's people; a named sender is held as named.
export const MAIL_WAIT_LABELS_MAX = 20;
export const MAIL_WAIT_SENDERS_MAX = 100;
const mailWaitLabel = z.string().trim().min(1).max(128);
const mailWaitSender = z.string().trim().toLowerCase().regex(/^([^@\s<>]+@|@)[^@\s<>]+\.[^@\s<>]+$/, 'an address, or @domain');
export const runTimerSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), at: localTime, note, effort: reasoningEffortSchema.optional() }),
  z.strictObject({ op: z.literal('move'), id: z.string().min(1).max(200), at: localTime }),
  z.strictObject({ op: z.literal('skip'), id: z.string().min(1).max(200), reason: note }),
  z.strictObject({ op: z.literal('rhythm'), day_minutes: minutes, night_minutes: minutes, reason: note }),
  z.strictObject({ op: z.literal('facts_spacing'), minutes: z.number().int().min(0).max(FACTS_SPACING_MAX_MINUTES), reason: note }),
  z.strictObject({ op: z.literal('effort'), level: reasoningEffortSchema, reason: note }),
  z.strictObject({ op: z.literal('mail_wait'), labels: z.array(mailWaitLabel).max(MAIL_WAIT_LABELS_MAX), senders: z.array(mailWaitSender).max(MAIL_WAIT_SENDERS_MAX),
    owner_mail_actions: z.boolean().optional(), reason: note }),
]);
export type RunTimer = z.infer<typeof runTimerSchema>;
export const RUN_SAFETY_KINDS = ['self_harm', 'medical_emergency'] as const;

const speaks = (outcome: RunEndOutcome) => outcome === 'send' || outcome === 'ask_owner';
export const endRunArgsSchema = z.strictObject({
  outcome: runEndOutcomeSchema,
  reason: z.string().trim().min(1).max(END_RUN_REASON_MAX_CHARS),
  message: z.string().trim().min(1).max(END_RUN_MESSAGE_MAX_CHARS).optional(),
  until: localTime.optional(),
  timers: z.array(runTimerSchema).max(END_RUN_TIMERS_MAX).optional(),
  safety: z.enum(RUN_SAFETY_KINDS).optional(),
  // Answers the owner can tap for the one question an ask_owner message asks; a tap comes back as their own message.
  replies: z.array(z.string().trim().min(1).max(QUICK_REPLY_LABEL_MAX_CHARS)).min(1).max(OFFER_REPLIES_MAX_CHOICES)
    .refine(choices => new Set(choices.map(choice => choice.toLowerCase())).size === choices.length, 'replies repeat').optional(),
}).refine((args) => speaks(args.outcome) === (args.message !== undefined), {
  error: 'message goes with send and ask_owner, and only with them',
  path: ['message'],
}).refine((args) => args.until === undefined || args.outcome === 'follow_up', {
  error: 'until goes with follow_up only',
  path: ['until'],
}).refine((args) => args.safety === undefined || speaks(args.outcome), {
  error: 'safety goes with words the owner gets: send or ask_owner',
  path: ['safety'],
}).refine((args) => args.replies === undefined || args.outcome === 'ask_owner', {
  error: 'replies go with ask_owner only',
  path: ['replies'],
});
export type EndRunArgs = z.infer<typeof endRunArgsSchema>;

export const endRunResultSchema = z.strictObject({ ended: z.literal(true), outcome: runEndOutcomeSchema });
export type EndRunResult = z.infer<typeof endRunResultSchema>;
