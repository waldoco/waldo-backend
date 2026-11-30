import { DEFAULT_BASELINE, type BaselineSlot } from '../tasks/loop-jobs';

// The owner's three day turns as their controls name them: the loop's baseline slots (tasks/loop-jobs.ts). Their default
// times are the loop's, so a control never shows a time the loop does not keep.
export type CardId = 'card:brief' | 'card:midday' | 'card:close';
export type DayCard = Readonly<{ id: CardId; name: string; slot: BaselineSlot; defaultTime: string }>;

const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
export const DAY_CARDS: readonly DayCard[] = [
  { id: 'card:brief', name: 'The Daily Brief', slot: 'brief', defaultTime: clock(DEFAULT_BASELINE.brief) },
  { id: 'card:midday', name: 'Check-in', slot: 'check_in', defaultTime: clock(DEFAULT_BASELINE.check_in) },
  { id: 'card:close', name: 'The Close', slot: 'close', defaultTime: clock(DEFAULT_BASELINE.close) },
];
