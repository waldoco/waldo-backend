import type { WaldoNotes } from '@waldo/contracts';
import { MEMORY_FILES_LEAD } from '../prompt/messaging-behavior';
import { quoted } from '../prompt/turn-prompt';
import { fence, pinnedIn, profileClaims, statedReading, type Claim, type ClaimStore } from './claims';
import { linesOf, MEMORY_FILE_NAMES, tokensOf, type MemoryFile, type MemoryFileBudgets, type MemoryFiles, type MemoryLine } from './memory-files';

// What every run sees of Waldo's memory files: each file whole, in one fixed order, so the block stays the same from run to
// run until a revision changes it. An owner line is tagged as theirs; a line a run wrote after reading someone else's words is
// shown as quoted data. Code never cuts a file: one over its budget is shown whole with a line asking Waldo to condense it.

const lineText = (line: MemoryLine): string =>
  line.by === 'owner' ? `[owner] ${fence(line.text)}` : line.outside ? `[outside] ${quoted(line.text)}` : fence(line.text);

export const memoryFileText = (file: MemoryFile, budget: number): string => {
  const tokens = tokensOf(file.lines);
  const body = file.lines.length ? file.lines.map(lineText).join('\n') : '(empty)';
  const over = tokens > budget ? `\n(${file.name} is over its budget of ${budget} tokens: condense it in your own words when you next rewrite it, keeping the owner lines.)` : '';
  return `<${file.name} revision="${file.revision}" tokens="${tokens}" budget_tokens="${budget}">\n${body}\n</${file.name}>${over}`;
};

// Topic files are not loaded on every run: the section lists them by path and summary, a page at a time, never cut. A
// summary written after reading someone else's words is quoted as data like a line.
const topicIndex = (files: MemoryFiles): string => {
  const { files: topics, total, more } = files.topicPage(1);
  if (!total) return 'Topic files: none yet. Create one with memory_files when a person, project or health thread needs more than a line.';
  const shown = topics.map(file => {
    const summary = file.summary ?? '';
    return `- ${file.name} (revision ${file.revision}): ${file.lines.some(line => line.outside) ? quoted(summary) : fence(summary)}`;
  });
  return [`Topic files (view one with memory_files; ${total} in use):`, ...shown, ...(more ? [`- (${total - shown.length} more: view the index with memory_files, page 2 on)`] : [])].join('\n');
};

export const memoryFilesSection = (files: MemoryFiles, budgets: MemoryFileBudgets): string =>
  [MEMORY_FILES_LEAD, ...MEMORY_FILE_NAMES.map(name => memoryFileText(files.read(name), budgets[name])), topicIndex(files)].join('\n');

// The seed, once per file, while it has no revision: profile.md from what the pinned blocks show today (pins in order, then
// the newest unpinned notes; never a health note or a stated reading, which stay in claims), and notes.md from Waldo's notes
// page. A note the owner stated or confirmed seeds as an owner line, so Waldo never rewrites the owner's words from inference;
// one learned from outside content seeds as outside. health.md and constellation.md start empty: the runs fill them.
const ownersNote = (claim: Claim): boolean =>
  claim.origin === 'owner' || claim.source === 'stated' || claim.source === 'confirmed' || claim.verification_status === 'owner-grounded';
const profileSeed = (store: ClaimStore): MemoryLine[] => {
  const eligible = profileClaims(store).filter(claim => claim.kind !== 'health' && !statedReading(claim));
  const pinned = [...pinnedIn(eligible, 'profile'), ...pinnedIn(eligible, 'facts')];
  const rest = eligible.filter(claim => !pinned.includes(claim)).sort((a, b) => b.id - a.id);
  const seen = new Set<string>();
  return [...pinned, ...rest].flatMap(claim => {
    const text = linesOf(claim.text).join(' ');
    if (!text || seen.has(text)) return [];
    seen.add(text);
    return [{ text, by: ownersNote(claim) ? 'owner' as const : 'waldo' as const, outside: !ownersNote(claim) && claim.origin === 'untrusted' }];
  });
};

export const seedMemoryFiles = (files: MemoryFiles, store: ClaimStore, notes: WaldoNotes, at: number): void => {
  if (files.read('profile').revision === 0) {
    const lines = profileSeed(store);
    if (lines.length) files.insert({ name: 'profile', read_revision: 0, lines, written_by: 'waldo', reason: 'seeded from the pinned memory blocks', run_id: null, at });
  }
  if (files.read('notes').revision === 0 && notes.text.trim()) {
    const by = notes.written_by === 'owner' ? 'owner' as const : 'waldo' as const;
    files.insert({ name: 'notes', read_revision: 0, lines: linesOf(notes.text).map(text => ({ text, by, outside: by === 'waldo' && notes.outside })), written_by: 'waldo', reason: 'seeded from Waldo\'s notes page', run_id: null, at });
  }
};
