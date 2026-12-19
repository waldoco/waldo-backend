import type { WaldoNotes } from '@waldo/contracts';
import { MEMORY_FILES_LEAD } from '../prompt/messaging-behavior';
import { quoted } from '../prompt/turn-prompt';
import { fence, pinnedIn, profileClaims, type Claim, type ClaimStore } from './claims';
import { KNOW_THE_OWNER } from '../onboarding/know-the-owner';
import { linesOf, tokensOf, writeAsWaldo, type MemoryFile, type MemoryFileBudgets, type MemoryFiles, type MemoryLine } from './memory-files';

// What every run sees of Waldo's memory files: the card (the profile file) whole, and the index, which names every other place
// with when to read it. The rest is read when needed. An owner line is tagged as theirs; a line a run wrote after reading
// someone else's words is shown as quoted data. Code never cuts a file: one over its budget is shown whole with a line asking
// Waldo to condense it.

const lineText = (line: MemoryLine): string =>
  line.by === 'owner' ? `[owner] ${fence(line.text)}` : line.outside ? `[outside] ${quoted(line.text)}` : fence(line.text);

export const memoryFileText = (file: MemoryFile, budget: number): string => {
  const tokens = tokensOf(file.lines);
  const body = file.lines.length ? file.lines.map(lineText).join('\n') : '(empty)';
  const over = tokens > budget ? `\n(${file.name} is over its budget of ${budget} tokens: when you next change it, move what belongs in another place the index names there and condense the rest in your own words, keeping the owner lines. Nothing is dropped.)` : '';
  return `<${file.name} revision="${file.revision}" tokens="${tokens}" budget_tokens="${budget}">\n${body}\n</${file.name}>${over}`;
};

// Two topic files every owner has: what is on their mind now (it rides each turn's own message, after the history, so the note
// pass that keeps it never touches the top), and the small things worth learning about them, which the reviews propose.
export const NOW_FILE = 'owner/now.md';
export const OPEN_QUESTIONS_FILE = 'owner/open-questions.md';
const STANDING_FILES = [
  { name: NOW_FILE, summary: 'What is on the owner\'s mind now, and any temporary state: travel, illness, a heavy week.' },
  { name: OPEN_QUESTIONS_FILE, summary: 'Small things worth learning about the owner\'s body, mind, routine or people, to ask when one fits.' },
] as const;

// Every place Waldo keeps or reads what it knows, with when to read it. A topic file is listed by path and summary, a page at a
// time, never cut; a summary written after reading someone else's words is quoted as data like a line.
const PLACES = [
  '- health: the full health file: history, conditions and medicines over time, experiments and what worked. Read it before any health decision, plan or advice.',
  '- constellation: the people map, everyone around the owner and how they connect. Read it before you write to, about or for anyone outside the card\'s inner circle.',
  '- notes: your working notes: open threads, what you tried, what you are watching. Read them when a run starts with nothing pressing, and before you follow anything up.',
  `- ${NOW_FILE}: what is on their mind now and any temporary state. It is shown at the end of each message; update it when that changes.`,
  `- ${OPEN_QUESTIONS_FILE}: small things worth learning about the owner. Ask one when it fits, saying why it helps; take it off once answered.`,
  '- list_loops and list_responsibilities: projects, open loops and what you have promised. Read them before you promise, close or chase anything.',
  '- search_episodes: everything said before this conversation\'s window. Search it before you rely on something the owner said earlier.',
  '- get_health and query_health: live readings. Every number you give comes from here, never from memory.',
  '- told_today: what you already told them today. Check it before you send.',
  '- query_calendar, search_communication and read_thread: their calendar and mail. Read them before you plan their time or answer for them.',
];
const topicLines = (files: MemoryFiles): string[] => {
  const { files: topics, total, more } = files.topicPage(1);
  const shown = topics.filter(file => !STANDING_FILES.some(standing => standing.name === file.name)).map(file => {
    const summary = file.summary ?? '';
    return `- ${file.name}: ${file.lines.some(line => line.outside) ? quoted(summary) : fence(summary)}`;
  });
  if (!shown.length) return ['Topic files: none yet. Create one with memory_files when a person, project or health thread needs more than a line.'];
  return [`Topic files (read one with memory_files view):`, ...shown, ...(more ? [`- (${total - topics.length} more: view the index with memory_files, page 2 on)`] : [])];
};
// What a review worker proposes to learn about the owner, kept by the brain as one line per question with its why, for the
// brain to ask when one fits. A write the file cannot take (over its budget) is returned, not forced.
export type OpenQuestion = Readonly<{ question: string; why: string }>;
// outside: the worker read someone else's words (mail, pages), so its lines are marked outside like any such write.
export const addOpenQuestions = (files: MemoryFiles, questions: readonly OpenQuestion[], outside: boolean, budgetTokens: number, reason: string, at: number) => {
  seedStandingFiles(files, at);
  const current = files.read(OPEN_QUESTIONS_FILE);
  const content = [...current.lines.map(line => line.text), ...questions.map(each => `${each.question} (why: ${each.why})`)].join('\n');
  return writeAsWaldo(files, { name: OPEN_QUESTIONS_FILE, read_revision: current.revision, content, reason, run_id: null, at, budgetTokens, outside });
};

export const memoryIndexText = (files: MemoryFiles): string => ['<index>', ...PLACES, ...topicLines(files), '</index>'].join('\n');
export const memoryCardText = (files: MemoryFiles, budgets: MemoryFileBudgets): string => memoryFileText(files.read('profile'), budgets.profile);
export const memoryTopText = (card: string, index: string): string => [MEMORY_FILES_LEAD, KNOW_THE_OWNER, card, index].join('\n\n');

// What is on the owner's mind now, for the end of each message: the now file as it stands.
export const memoryNowText = (files: MemoryFiles, budgets: MemoryFileBudgets): string => memoryFileText(files.read(NOW_FILE), budgets.topic);

// The whole of it as it stands now, top then now, for a caller with no history to hold the top against.
export const memoryFilesSection = (files: MemoryFiles, budgets: MemoryFileBudgets): string =>
  [memoryTopText(memoryCardText(files, budgets), memoryIndexText(files)), memoryNowText(files, budgets)].join('\n\n');

export const seedStandingFiles = (files: MemoryFiles, at: number): void => {
  for (const { name, summary } of STANDING_FILES) {
    if (files.read(name).revision === 0) files.insert({ name, read_revision: 0, lines: [], summary, written_by: 'waldo', reason: 'every owner has this file', run_id: null, at });
  }
};

// The seed, once per file, while it has no revision: profile.md from what the pinned blocks show today (pins in order, then
// the newest unpinned notes; never a health note, which belongs in health.md), and notes.md from Waldo's notes
// page. A note the owner stated or confirmed seeds as an owner line, so Waldo never rewrites the owner's words from inference;
// one learned from outside content seeds as outside. health.md and constellation.md start empty: the runs fill them.
const ownersNote = (claim: Claim): boolean =>
  claim.origin === 'owner' || claim.source === 'stated' || claim.source === 'confirmed' || claim.verification_status === 'owner-grounded';
const profileSeed = (store: ClaimStore): MemoryLine[] => {
  const eligible = profileClaims(store).filter(claim => claim.kind !== 'health');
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
