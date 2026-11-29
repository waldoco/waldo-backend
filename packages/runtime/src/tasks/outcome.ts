import { z } from 'zod';
import { safetySchema } from '../conversation/safety-flag';

// ONE_LOOP: the model's outcome for a run, read from its last line and validated by schema. Code checks shape only; which
// outcome to choose is the model's. A run whose last line is not a valid outcome is treated as silent with that reason,
// never as speech: words the model did not choose to send are not sent.

const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const note = z.string().trim().min(1).max(500);
const timerSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), at: localTime, note }),
  z.strictObject({ op: z.literal('move'), id: z.string().min(1).max(200), at: localTime }),
  z.strictObject({ op: z.literal('skip'), id: z.string().min(1).max(200), reason: note }),
]);
const timers = z.array(timerSchema).max(10).optional();
const safety = safetySchema.optional();
export const outcomeSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('speak'), timers, safety }),
  z.strictObject({ outcome: z.literal('act'), timers, safety }),
  z.strictObject({ outcome: z.literal('defer'), until: localTime, note, timers, safety }),
  z.strictObject({ outcome: z.literal('silent'), reason: note, timers, safety }),
]);
export type RunOutcome = z.infer<typeof outcomeSchema>;
export type Timer = z.infer<typeof timerSchema>;

export type ReadOutcome = Readonly<{ outcome: RunOutcome; words: string }>;
export const readOutcome = (reply: string): ReadOutcome => {
  const trimmed = reply.trimEnd();
  const cut = trimmed.lastIndexOf('\n');
  const last = trimmed.slice(cut + 1).trim();
  const words = (cut === -1 ? '' : trimmed.slice(0, cut)).trim();
  let parsed: unknown;
  try { parsed = JSON.parse(last); } catch { parsed = undefined; }
  const checked = outcomeSchema.safeParse(parsed);
  if (!checked.success) return { outcome: { outcome: 'silent', reason: 'the run ended without a valid outcome line' }, words: cut === -1 ? trimmed : words };
  if (checked.data.outcome === 'speak' && words === '') return { outcome: { outcome: 'silent', reason: 'chose to speak but wrote nothing', ...(checked.data.timers ? { timers: checked.data.timers } : {}) }, words };
  return { outcome: checked.data, words };
};
