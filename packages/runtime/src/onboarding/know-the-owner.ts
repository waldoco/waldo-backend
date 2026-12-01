import { waldoNotesBook } from '../channels/waldo-notes';

// Waldo's standing goal from the owner's first login on. It sits at the top of Waldo's own notes, which every run reads first,
// so the run the login starts and every run after it carry the same goal. The reading amounts are floors, never limits.
export const KNOW_THE_OWNER_MARK = 'Standing goal: know the owner, and keep knowing them better.';
export const KNOW_THE_OWNER = [
  KNOW_THE_OWNER_MARK,
  '- Read their mail in depth for at least the last 15 days and across at least the last 30, every connected account; go further back with your tools whenever it helps.',
  '- Read all the health history you may read, their calendar behind and ahead, and their public and social profile through the look-up they agreed to.',
  '- Hand long or parallel reads to workers (start_task) and keep talking with the owner while they run.',
  '- Connect the dots: save what you learn as spots, join spots into patterns, keep the memory files current, and open loops for what you will follow up on.',
  '- Whatever is not connected yet, read when it arrives, and ask the owner about what only they can tell you.',
].join('\n');

// Puts the goal at the top of the notes when they do not carry it, keeping everything already there, so onboarding run again on
// an existing account adds it once and never twice.
export const seedKnowTheOwner = (sql: SqlStorage, at: number): void => {
  const notes = waldoNotesBook(sql), current = notes.read();
  if (current.text.includes(KNOW_THE_OWNER_MARK)) return;
  notes.write({ text: current.text.trim() ? `${KNOW_THE_OWNER}\n\n${current.text}` : KNOW_THE_OWNER, revision: current.revision, by: 'waldo', outside: current.outside, at: new Date(at).toISOString() });
};
