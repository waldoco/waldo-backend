import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ownerSkills } from '../src/skills/owner-skills';

const inObject = <T>(name: string, work: (sql: SqlStorage) => T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => work(state.storage.sql));

describe('owner skills', () => {
  it('versions Waldo edits until the owner edits, then holds Waldo\'s as a proposal', async () => {
    await inObject('skills-1', sql => {
      const skills = ownerSkills(sql, () => 1);
      expect(skills.write('book-travel', 'How to book trips', 'Aisle seats.', 'waldo')).toEqual({ ok: true, applied: 'version', version: 1 });
      expect(skills.write('book-travel', 'How to book trips', 'Aisle seats, morning flights.', 'waldo')).toMatchObject({ applied: 'version', version: 2 });
      expect(skills.write('book-travel', 'How to book trips', 'Window seats.', 'owner')).toMatchObject({ applied: 'version', version: 3 });
      expect(skills.write('book-travel', 'How to book trips', 'Aisle seats again.', 'waldo')).toMatchObject({ applied: 'proposal', version: 3 });
      expect(skills.load('book-travel')).toMatchObject({ body: 'Window seats.', proposal: 'Aisle seats again.', locked: true });
      expect(skills.retire('book-travel', 'waldo')).toBe(false);
      expect(skills.accept('book-travel')).toMatchObject({ applied: 'version', version: 4 });
      expect(skills.load('book-travel')!.body).toBe('Aisle seats again.');
      expect(skills.versions('book-travel').map(v => v.set_by)).toEqual(['waldo', 'waldo', 'owner', 'owner']);
    });
  });
  it('refuses bad names and empty bodies, and indexes summaries only', async () => {
    await inObject('skills-2', sql => {
      const skills = ownerSkills(sql, () => 1);
      expect(skills.write('Bad Name', 's', 'b', 'waldo')).toEqual({ ok: false, reason: 'invalid' });
      expect(skills.write('ok', 's', '  ', 'waldo')).toEqual({ ok: false, reason: 'invalid' });
      skills.write('training-week', 'Reading the training week', 'Long body text', 'waldo');
      expect(skills.index()).toBe('- training-week: Reading the training week');
    });
  });
});
