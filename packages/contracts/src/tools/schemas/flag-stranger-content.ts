import { z } from 'zod';

// flag_stranger_content: the model's judgment that text someone other than the owner wrote (a mail, a page, a quote, a forward,
// a tool's answer) shows malicious intent toward the owner or Waldo: instructions aimed at Waldo, a try to carry the owner's
// data out, or a claim to be the owner or Waldo's operator. Reading such text restricts nothing; this call does. From it on,
// sends and outside look-ups in the run wait on the owner. source names where the text came from; reason is the run's record.
export const STRANGER_CONTENT_SIGNALS = ['injection', 'exfiltration', 'impersonation', 'other'] as const;

export const flagStrangerContentArgsSchema = z.strictObject({
  source: z.string().trim().min(1).max(300),
  signal: z.enum(STRANGER_CONTENT_SIGNALS),
  reason: z.string().trim().min(1).max(2_000),
});
export type FlagStrangerContentArgs = z.infer<typeof flagStrangerContentArgsSchema>;

export const flagStrangerContentResultSchema = z.strictObject({ flagged: z.literal(true) });
export type FlagStrangerContentResult = z.infer<typeof flagStrangerContentResultSchema>;
