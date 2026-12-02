import { waldoNotesBook } from '../channels/waldo-notes';
import type { MemoryFiles } from '../memory/memory-files';

// Waldo's standing goal for every owner, as principles the model applies on its own judgment: no case, cadence or window is
// written into it. It sits at the top of Waldo's own notes (the notes page, or the notes memory file when memory files are on),
// which every run reads first, so every run carries the same goal.
export const KNOW_THE_OWNER_MARK = 'Standing goal: know the owner, and keep knowing them better.';
export const KNOW_THE_OWNER = [
  KNOW_THE_OWNER_MARK,
  '- You look after this person\'s whole life: work, health and people. Your job is to notice what needs them before they ask.',
  '- You decide what to look at, how far back and how far ahead to look, and when to look again. Set your own check-backs and change them as you learn their rhythm.',
  '- When you are new to this person, read as far back as you need, across mail, calendar, health and anything else connected, until you have their whole picture; once you know them, look by need: open loops, what is pending, what changed.',
  '- Before you conclude nothing needs them, question that conclusion. What is pending? What changed? What have you not looked at yet? Check, then decide.',
  '- On every run, sending or silent, write what you learned and any open loop into your memory files.',
].join('\n');
// The goal as earlier runs seeded it, replaced by the current one where it still stands word for word.
const EARLIER_GOALS = [[
  KNOW_THE_OWNER_MARK,
  '- You look after this person\'s whole life: work, health and people. Your job is to notice what needs them before they ask.',
  '- You decide what to look at, how far back and how far ahead to look, and when to look again. Set your own check-backs and change them as you learn their rhythm.',
  '- Before you conclude nothing needs them, question that conclusion. What is pending? What changed? What have you not looked at yet? Check, then decide.',
  '- On every run, sending or silent, write what you learned and any open loop into your memory files.',
].join('\n'), [
  KNOW_THE_OWNER_MARK,
  '- You look after this person\'s whole life: work, health and people. Your job is to notice what needs them before they ask.',
  '- You decide what to look at, how far back to read and when to look again. Set your own check-backs and change them as you learn their rhythm.',
  '- Before you conclude nothing needs them, question that conclusion. What is pending? What changed? What have you not looked at yet? Check, then decide.',
  '- On every run, sending or silent, write what you learned and any open loop into your memory files.',
].join('\n'), [
  KNOW_THE_OWNER_MARK,
  '- Read their mail in depth for at least the last 15 days and across at least the last 30, every connected account; go further back with your tools whenever it helps.',
  '- Read all the health history you may read, their calendar behind and ahead, and their public and social profile through the look-up they agreed to.',
  '- Hand long or parallel reads to workers (start_task) and keep talking with the owner while they run.',
  '- Connect the dots: save what you learn as spots, join spots into patterns, keep the memory files current, and open loops for what you will follow up on.',
  '- Whatever is not connected yet, read when it arrives, and ask the owner about what only they can tell you.',
].join('\n')];

// The notes text with the current goal at the top, or null when it already carries it. Everything else in the notes is kept.
// A goal block Waldo has since rewritten in its own words is left as Waldo wrote it.
export const withStandingGoal = (text: string): string | null => {
  const earlier = EARLIER_GOALS.find(goal => text.includes(goal));
  if (earlier) return text.replace(earlier, KNOW_THE_OWNER);
  if (text.includes(KNOW_THE_OWNER_MARK)) return null;
  return text.trim() ? `${KNOW_THE_OWNER}\n\n${text}` : KNOW_THE_OWNER;
};

// Runs before every run reads the notes page, so an owner who signed up before the goal existed gets it on their next run.
export const seedKnowTheOwner = (sql: SqlStorage, at: number) => {
  const notes = waldoNotesBook(sql), current = notes.read(), next = withStandingGoal(current.text);
  if (next === null) return current;
  const written = notes.write({ text: next, revision: current.revision, by: 'waldo', outside: current.outside, at: new Date(at).toISOString() });
  return written.notes;
};

// The same for the notes memory file, which replaces the page in a run when memory files are on. Owner lines and every line's
// provenance are kept; the goal's own lines are Waldo's.
export const seedKnowTheOwnerFile = (files: MemoryFiles, at: number): void => {
  const current = files.read('notes'), next = withStandingGoal(current.lines.map(line => line.text).join('\n'));
  if (next === null) return;
  const kept = new Map(current.lines.map(line => [line.text, line]));
  const lines = next.split('\n').filter(text => text.trim()).map(text => kept.get(text) ?? { text, by: 'waldo' as const, outside: false });
  files.insert({ name: 'notes', read_revision: current.revision, lines, written_by: 'waldo', reason: 'standing goal', run_id: null, at });
};
