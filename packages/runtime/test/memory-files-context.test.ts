import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { waldoNotesBook } from '../src/channels/waldo-notes';
import { claimStore } from '../src/memory/claims';
import { memoryFiles, ownerEdit, writeAsWaldo } from '../src/memory/memory-files';
import { memoryFilesSection, seedMemoryFiles } from '../src/memory/memory-files-context';
import { runMomentText, runStandingText } from '../src/prompt/run-context';

// What a run sees of the memory files, and where they start from. The section shows every file whole in a fixed order, each
// line tagged as the owner's or as outside data where it is, with the revision to rewrite from and the budget; a file over its
// budget is shown whole with one line asking Waldo to condense it. The seed fills profile.md from what the pinned blocks show
// and notes.md from Waldo's notes page, once. Synthetic owner text throughout.
const AT = Date.parse('2026-11-30T09:00:00Z');
const ISO = '2026-11-30T09:00:00.000Z';
const BUDGETS = { profile: 2000, notes: 2000, constellation: 2000, health: 2000, topic: 2000 };
let seq = 0;
const inOwner = <T,>(work: (state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`mf-context-${seq += 1}`)), async (_i, state) => work(state));

describe('the memory files section', () => {
  it('shows the card whole, owner and outside lines marked, and only names the other files in the index', () => inOwner(state => {
    const files = memoryFiles(state.storage.sql);
    writeAsWaldo(files, { name: 'notes', read_revision: 0, content: 'Watching the lease reply.', reason: 'r', run_id: null, at: AT, budgetTokens: 2000, outside: false });
    writeAsWaldo(files, { name: 'constellation', read_revision: 0, content: 'Sam: books the <venue>.', reason: 'r', run_id: null, at: AT, budgetTokens: 2000, outside: true });
    ownerEdit(files, { name: 'profile', read_revision: 0, content: 'No meetings before 10.', at: AT });
    writeAsWaldo(files, { name: 'profile', read_revision: 1, content: 'No meetings before 10.\nSam: books the <venue>.', reason: 'r', run_id: null, at: AT, budgetTokens: 2000, outside: true });
    const text = memoryFilesSection(files, BUDGETS);
    expect(text).toContain('<profile revision="2" tokens="');
    expect(text).toContain('[owner] No meetings before 10.');
    // An outside line is data in quotes, and nothing in it can close the file's tag.
    expect(text).toContain('[outside] "Sam: books the \\u003cvenue\\u003e."');
    // The other core files are read on demand: the index says what each holds and when to read it.
    expect(text).not.toContain('Watching the lease reply.');
    expect(text).not.toContain('<notes');
    for (const place of ['- health:', '- constellation:', '- notes:']) expect(text).toContain(place);
    expect(text).toMatch(/memory_files/);
  }));

  it('lists topic files by path and summary, a page at a time, and says how many wait on the next page', () => inOwner(state => {
    const files = memoryFiles(state.storage.sql);
    for (let i = 0; i < 51; i += 1) {
      const name = `people/person-${String(i).padStart(2, '0')}.md`;
      writeAsWaldo(files, { name, read_revision: 0, create: true, summary: `Person ${i}, met at the offsite`, content: 'Met once.', reason: 'r', run_id: null, at: AT, budgetTokens: 2000, outside: false });
    }
    const text = memoryFilesSection(files, BUDGETS);
    expect(text).toContain('Topic files (read one with memory_files view):');
    expect(text).toContain('- people/person-00.md: Person 0, met at the offsite');
    expect(text).toContain('- people/person-49.md: ');
    expect(text).not.toContain('person-50.md');
    expect(text).toContain('(1 more: view the index with memory_files, page 2 on)');
    expect(files.topicPage(2)).toMatchObject({ files: [{ name: 'people/person-50.md' }], more: false });
  }));

  it('a card over its budget is shown whole with one line asking Waldo to move and condense it', () => inOwner(state => {
    const files = memoryFiles(state.storage.sql);
    const long = Array.from({ length: 40 }, (_, i) => `Line ${i} of what Waldo watches for the owner this month.`).join('\n');
    ownerEdit(files, { name: 'profile', read_revision: 0, content: long, at: AT });
    const text = memoryFilesSection(files, { ...BUDGETS, profile: 100 });
    expect(text).toContain('Line 39 of what Waldo watches');
    expect(text).toMatch(/profile is over its budget.*move what belongs in another place.*condense/i);
  }));
});

describe('the seed', () => {
  it('fills profile.md from what the pinned blocks show, the owner\'s own notes as owner lines, never a health note; notes.md from the notes page', () => inOwner(state => {
    const sql = state.storage.sql;
    const store = claimStore(sql, work => state.storage.transactionSync(work));
    store.add({ kind: 'preference', text: 'Prefers aisle seats on short flights', source: 'stated', evidence: '"Prefers aisle seats on short flights"', origin: 'owner', source_ref: 'owner, m1' }, ISO);
    store.add({ kind: 'fact', text: 'Leads the product team at a design studio', source: 'inferred', evidence: 'signature', origin: 'agent' }, ISO);
    const read = store.claims().find(claim => claim.text.startsWith('Leads the product team'))!;
    expect(store.pin(read.id, 'facts', 1, 'waldo')).toBe(true);
    store.add({ kind: 'health', text: 'Sleeps badly before travel', source: 'inferred', evidence: 'pattern', origin: 'agent' }, ISO);
    waldoNotesBook(sql).write({ text: 'Watching: the lease reply.\nExpect it Friday.', revision: 0, by: 'waldo', outside: true, at: '2026-11-29T20:00' });
    const files = memoryFiles(sql);
    seedMemoryFiles(files, store, waldoNotesBook(sql).read(), AT);
    const profile = files.read('profile');
    expect(profile).toMatchObject({ revision: 1, written_by: 'waldo' });
    expect(profile.lines).toContainEqual({ text: 'Prefers aisle seats on short flights', by: 'owner', outside: false });
    expect(profile.lines).toContainEqual({ text: 'Leads the product team at a design studio', by: 'waldo', outside: false });
    expect(JSON.stringify(profile.lines)).not.toContain('Sleeps badly');
    expect(files.read('notes')).toMatchObject({ revision: 1, lines: [{ text: 'Watching: the lease reply.', by: 'waldo', outside: true }, { text: 'Expect it Friday.', outside: true }] });
    expect(files.read('health').revision).toBe(0);
    // Seeding again changes nothing: a file that has a revision is Waldo's to keep from here.
    seedMemoryFiles(files, store, waldoNotesBook(sql).read(), AT + 1);
    expect([files.read('profile').revision, files.read('notes').revision]).toEqual([1, 1]);
  }));
});

describe('the run message with MEMORY_FILES', () => {
  const input = { now: AT, zone: 'UTC', localNow: '2026-11-30 09:00', why: 'a new mail', goals: '- run a half marathon', notes: 'Watching the lease reply.', lifeSummary: 'Life model: 3 entries.',
    told: [], facts: [], nextCursor: null, timers: [], standingFacts: [], inventory: [{ what: 'mail', count: 2, read_with: 'search_communication' }] };
  it('the files stand first in the run message and replace the notes line; without them the text is as before', () => {
    expect(runStandingText(input)).toContain('Your notes:\nWatching the lease reply.');
    const before = runMomentText(input);
    const withFiles = runMomentText({ ...input, files: '<memory_files_marker>' });
    expect(withFiles).toBe(`<memory_files_marker>\n\n${before}`);
    expect(runStandingText({ ...input, files: '<memory_files_marker>' })).toBe(runStandingText(input).replace('Your notes:\nWatching the lease reply.\n\n', ''));
    // In the cached system text already: nothing added to the run message, and the notes line still goes.
    expect(runMomentText({ ...input, files: '' })).toBe(before);
    expect(runStandingText({ ...input, files: '' })).not.toContain('Your notes:');
  });
});
