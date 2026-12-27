import { z } from 'zod';

// A person in the owner's memory: one identity that claims about them link to. Who someone is, which ring they belong in and
// which person a name means are the model's calls, and the owner's corrections stand over them; the code holds the shape.
export const PERSON_RINGS = ['inner', 'close', 'wider'] as const;
export const personRingSchema = z.enum(PERSON_RINGS);
export type PersonRing = z.infer<typeof personRingSchema>;
export const PERSON_NAME_MAX = 120;
export const PERSON_RELATION_MAX = 60;

// subject: the claim is about them ("Priya is my sister"). object: they are the other side of it ("I owe Sam a reply").
// mention: they appear in it.
export const personRoleSchema = z.enum(['subject', 'object', 'mention']);
// ref names a person memory already holds (the id a read showed); name starts a new one. relation is the claim's phrase for
// the person ("sister", "manager at Acme"). This is the chat model's shape; the addresses a person is known by come from what
// Waldo sees in mail and the calendar, written by the claim store's own writers (PersonWrite).
// One line of plain text: a name or relation is shown to later model calls as a line of its own, so it carries no line break
// or other control character. The range is written out instead of \p{Cc}: the pattern goes to the model's provider
// with the tool, and not every provider's regex engine has Unicode classes.
const personText = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f-\x9f]+$/, 'one line of text, no control characters');
export const personLinkSchema = z.strictObject({
  ref: z.int().positive().optional(),
  name: personText(PERSON_NAME_MAX).optional(),
  role: personRoleSchema,
  relation: personText(PERSON_RELATION_MAX).optional(),
  // How close the person is, as Waldo reads it from the evidence (who the owner writes to, meets, corrects it about). It is
  // Waldo's proposal: a ring the owner set stands over it, and the owner confirms or corrects it.
  ring: personRingSchema.optional(),
}).refine((link) => (link.ref === undefined) !== (link.name === undefined), 'a person link names an existing ref or a new name, not both');
export type PersonLink = z.infer<typeof personLinkSchema>;
export const personAddressesSchema = z.array(z.email().max(320)).min(1);
// The owner's ring (the app's person.ring) always stands over one Waldo proposed.
export type PersonWrite = PersonLink & Readonly<{ ring?: PersonRing; addresses?: readonly string[] }>;

// A date that comes round each year (a birthday) is --MM-DD; one with a known year is YYYY-MM-DD. Both must be real days.
const realDay = (month: number, day: number, year = 2024): boolean => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
export const claimOnDateSchema = z.string().refine((value) => {
  const yearly = /^--(\d{2})-(\d{2})$/.exec(value);
  if (yearly) return realDay(Number(yearly[1]), Number(yearly[2]));
  const dated = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return dated !== null && realDay(Number(dated[2]), Number(dated[3]), Number(dated[1]));
}, 'a date as --MM-DD (every year) or YYYY-MM-DD');
