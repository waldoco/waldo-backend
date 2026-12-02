import { z } from 'zod';
import { skillNameSchema } from '../../prompt/skill';
export const skillsListArgsSchema = z.strictObject({});
export const skillsVersionArgsSchema = z.strictObject({ name: skillNameSchema, version: z.int().positive() });
export type SkillsVersionArgs = z.infer<typeof skillsVersionArgsSchema>;
// Waldo writes or revises one of its own skills: a how-to in words it loads later with skills_load. A skill the owner edited is
// theirs, so Waldo's revision waits as a proposal they accept or drop.
export const writeSkillArgsSchema = z.strictObject({
  name: skillNameSchema.describe('Lowercase words joined by hyphens, e.g. book-their-travel. The same name revises that skill.'),
  summary: z.string().trim().min(1).max(200).describe('One line on when to load it.'),
  body: z.string().trim().min(1).max(40_000).describe('The whole how-to, in words; a revision replaces it, and every version is kept.'),
});
export type WriteSkillArgs = z.infer<typeof writeSkillArgsSchema>;
