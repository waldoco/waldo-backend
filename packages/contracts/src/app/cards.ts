import { z } from 'zod';
import { epochMsV1Schema, REPLY_TEXT_MAX_CHARS } from './parts';

// Cards beyond the approvals desk (rebuild ruling 20). An approval card keeps its own contract (approvals.ts: approve, edit,
// skip, defer, undo); this adds two things every card surface can do: reply to a card in words, and answer a question Waldo
// asked mid-run, after which the same run resumes with the answer. An edit or a reply is also recorded as feedback on the card.
// `cards=1` in the app contract header.
export const APP_CARDS_CONTRACT_REVISION = 1;
export const APP_QUESTION_OPTIONS_MAX_V1 = 6;
const oneLine = (max: number) => z.string().min(1).max(max).regex(/\S/).regex(/^[^\r\n\u2028\u2029]*$/);

// A question Waldo asked and is waiting on. Options are Waldo's suggested answers; free text is always allowed unless
// `options_only`, which Waldo sets only when the run can act on nothing else (a choice between calendars, say).
export const appQuestionCardV1Schema = z.strictObject({
  question_id: z.string().min(1).max(120), asked_at: epochMsV1Schema, expires_at: epochMsV1Schema.nullable(),
  question: z.string().min(1).max(1_000).regex(/\S/),
  options: z.array(z.strictObject({ id: z.string().min(1).max(40), label: oneLine(80) })).max(APP_QUESTION_OPTIONS_MAX_V1),
  options_only: z.boolean(),
  state: z.enum(['open', 'answered', 'expired', 'withdrawn']),
}).refine(card => !card.options_only || card.options.length >= 2, { error: 'an options-only question offers at least two', path: ['options'] })
  .refine(card => new Set(card.options.map(option => option.id)).size === card.options.length, { error: 'option ids are distinct', path: ['options'] });

export const appQuestionAnswerRequestV1Schema = z.strictObject({
  question_id: z.string().min(1).max(120), request_id: z.uuid(),
  answer: z.union([z.strictObject({ option_id: z.string().min(1).max(40) }), z.strictObject({ text: z.string().min(1).max(REPLY_TEXT_MAX_CHARS).regex(/\S/) })]),
});
// resumed: the run took the answer; already_answered: an earlier answer stands (the first one wins on every surface).
export const appQuestionAnswerResultV1Schema = z.strictObject({ state: z.enum(['resumed', 'already_answered', 'expired', 'withdrawn', 'not_found', 'option_only']) });

// A reply in words to any card (an approval, an update card, a question): Waldo reads it as the owner's message about that card.
export const appCardReplyRequestV1Schema = z.strictObject({
  card: z.strictObject({ kind: z.enum(['approval', 'question', 'update']), id: z.string().min(1).max(120) }),
  text: z.string().min(1).max(REPLY_TEXT_MAX_CHARS).regex(/\S/), request_id: z.uuid(),
});
export const appCardReplyResultV1Schema = z.strictObject({ state: z.enum(['accepted', 'not_found']) });
export type AppQuestionCardV1 = z.infer<typeof appQuestionCardV1Schema>;
export type AppQuestionAnswerRequestV1 = z.infer<typeof appQuestionAnswerRequestV1Schema>;
