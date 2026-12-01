import { waldoNotesBook } from '../channels/waldo-notes';

// Waldo's standing goal from the owner's first login on. It opens Waldo's own notes, which every run reads first, so the run
// the login starts and every run after it carry the same goal, and Waldo revises it as it learns. The reading amounts are
// floors, never limits: Waldo reads further whenever the owner's life calls for it.
export const KNOW_THE_OWNER = [
  'Standing goal: know the owner, and keep knowing them better.',
  '- Read their mail in depth for at least the last 15 days and across at least the last 30, every connected account.',
  '- Read all the health history you may read, their calendar behind and ahead, and their public and social profile through the look-up they agreed to.',
  '- Hand long or parallel reads to workers (start_task) and keep talking with the owner while they run.',
  '- Connect the dots: save what you learn as spots, join spots into patterns, keep the memory files current, and open loops for what you will follow up on.',
  '- Whatever is not connected yet, read when it arrives, and ask the owner about what only they can tell you.',
].join('\n');

// Seeds the notes with the goal only when Waldo has never written them, so a page Waldo or the owner wrote is never touched.
export const seedKnowTheOwner = (sql: SqlStorage, at: number): void => {
  const notes = waldoNotesBook(sql);
  if (notes.read().revision === 0) notes.write({ text: KNOW_THE_OWNER, revision: 0, by: 'waldo', outside: false, at: new Date(at).toISOString() });
};
