import { describe, expect, it } from 'vitest';
import { writeSkillArgsSchema } from './skills';

describe('write_skill', () => {
  it('takes a hyphenated name, a one-line summary and the whole how-to', () => {
    const ok = { name: 'book-their-travel', summary: 'Load before booking any trip.', body: 'Aisle seats, morning flights, a hotel near the office.' };
    expect(writeSkillArgsSchema.safeParse(ok).success).toBe(true);
    expect(writeSkillArgsSchema.safeParse({ ...ok, body: 'x'.repeat(40_000) }).success).toBe(true);
    for (const bad of [{ name: 'Book Travel' }, { name: '' }, { summary: '' }, { summary: 'x'.repeat(201) }, { body: ' ' }, { body: 'x'.repeat(40_001) }, { version: 2 }]) {
      expect(writeSkillArgsSchema.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
  });
});
