import { fenced } from './turn-prompt';

// Updates carry mail subjects and sender names other people wrote, and the text of update cards written from them.
export const updatesSection = (updates: string): string =>
  `${fenced('updates since the last main card, from the owner\'s calendar and inbox', updates).trimStart()}\nThese changes came in since the last main card (some were already sent as update cards). Reflect what they mean in this card; do not repeat an update word for word.`;

// How a message reads where proactive work reaches the owner, by what that surface shows (proactive-surface.ts READS).
export type ReadsAs = 'cards' | 'chat';
