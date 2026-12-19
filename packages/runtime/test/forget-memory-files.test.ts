import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { forgetMemoryFiles, memoryFiles, ownerEdit, writeAsWaldo } from '../src/memory/memory-files';
import { historyEpoch, memoryTop } from '../src/memory/memory-top';

// memory_files: Waldo's four files keep every revision, so a forget has to reach the history, not only the file the next
// run reads. A forget strips every line that carries the topic from every revision, the owner's lines included (a forget
// wins over a kept line), records one 'forget' revision that names no topic, and leaves a word that only contains it alone.
// Erase drops the table with everything else in the owner object. Synthetic owner text throughout.
const AT = Date.parse('2026-11-30T09:00:00Z');
const BIG = 10_000;
const seed = (sql: SqlStorage) => {
  const files = memoryFiles(sql);
  writeAsWaldo(files, { name: 'constellation', read_revision: 0, content: 'Ann Varga: the landlord, writes about the lease.\nThe annual review is in March.', reason: 'Ann wrote twice this week', run_id: 'run-1', at: AT, budgetTokens: BIG, outside: false });
  ownerEdit(files, { name: 'constellation', read_revision: 1, content: 'Ann Varga: the landlord, writes about the lease.\nThe annual review is in March.\nAnn prefers calls.', at: AT + 1 });
  writeAsWaldo(files, { name: 'notes', read_revision: 0, content: 'Watching the gym booking.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
  return files;
};

describe('a forget reaches every revision of the memory files', () => {
  it('strips the carrying lines from every revision, owner lines included, and records a forget revision with no topic', () =>
    runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('mf-forget')), async (_i, state) => {
      const sql = state.storage.sql;
      const files = seed(sql);
      expect(forgetMemoryFiles(sql, ['the dentist'], AT + 5)).toBe(0);
      expect(files.read('constellation').revision).toBe(2);

      expect(forgetMemoryFiles(sql, ['Ann'], AT + 5)).toBe(0);
      expect(JSON.stringify(sql.exec('SELECT * FROM memory_files').toArray())).not.toMatch(/\bAnn\b/);
      const current = files.read('constellation');
      expect(current).toMatchObject({ revision: 3, written_by: 'forget', lines: [{ text: 'The annual review is in March.', by: 'waldo' }] });
      expect(current.reason).not.toMatch(/Ann/);
      expect(files.read('constellation', 1).lines.map(line => line.text)).toEqual(['The annual review is in March.']);
      // A file the forget does not touch keeps its revisions as they were.
      expect(files.read('notes')).toMatchObject({ revision: 1, written_by: 'waldo' });
      // The next write after a forget reads the forget revision like any other.
      expect(writeAsWaldo(files, { name: 'constellation', read_revision: 3, content: 'The annual review is in March.\nSam joins the review.', reason: 'r', run_id: null, at: AT + 6, budgetTokens: BIG, outside: false })).toMatchObject({ ok: true, file: { revision: 4 } });
    }));

  it('erase reaches the revisions: deleteAll leaves no memory file behind', () =>
    runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('mf-erase')), async (_i, state) => {
      seed(state.storage.sql);
      await state.storage.deleteAll();
      expect(memoryFiles(state.storage.sql).read('constellation')).toMatchObject({ revision: 0, lines: [] });
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'memory_files'").one().n).toBe(0);
    }));

  it('forgetting a person removes their lines from a topic file in every revision, and a file named for them goes whole', () =>
    runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('mf-forget-topic')), async (_i, state) => {
      const sql = state.storage.sql, files = memoryFiles(sql);
      writeAsWaldo(files, { name: 'projects/launch.md', read_revision: 0, create: true, summary: 'The spring launch', content: 'Ann Varga signs off the copy.\nShip date 14 March.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
      writeAsWaldo(files, { name: 'projects/launch.md', read_revision: 1, content: 'Ann Varga signs off the copy.\nShip date 14 March.\nPrinter booked.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
      writeAsWaldo(files, { name: 'people/ann-varga.md', read_revision: 0, create: true, summary: 'Ann Varga, landlord', content: 'Writes about the lease.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
      expect(forgetMemoryFiles(sql, ['Ann Varga'], AT + 5)).toBe(0);
      expect(JSON.stringify(sql.exec('SELECT * FROM memory_files').toArray())).not.toMatch(/Ann|ann-varga/);
      expect(files.read('projects/launch.md', 1).lines.map(line => line.text)).toEqual(['Ship date 14 March.']);
      expect(files.read('projects/launch.md')).toMatchObject({ written_by: 'forget', summary: 'The spring launch' });
      expect(files.topics().map(file => file.name)).toEqual(['projects/launch.md']);
    }));

  it('drops the card and index held at the top of a conversation (memory_top), so no request shows the forgotten line again', () =>
    runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('mf-forget-top')), async (_i, state) => {
      const sql = state.storage.sql;
      seed(sql);
      const top = memoryTop(sql), epoch = historyEpoch('m', [{ role: 'user', content: 'Hi.' }]);
      top({ card: 'Ann Varga: the landlord, writes about the lease.', index: '-' }, epoch, AT + 2);
      forgetMemoryFiles(sql, ['Ann Varga'], AT + 3);
      expect(sql.exec<{ card: string }>('SELECT card FROM memory_top').toArray()).toEqual([]);
      expect(top({ card: 'The annual review is in March.', index: '-' }, epoch, AT + 4).card).toBe('The annual review is in March.');
    }));
});
