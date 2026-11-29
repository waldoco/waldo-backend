import { localDay, zonedMinute, type LoopJobs } from '../tasks/loop-jobs';

// The memory upkeep the model can see and move with its other timers: the nightly pass over the day (consolidation and the
// join into the map) and the weekly review. Both are life_review rows in the loop's schedule, told apart by their id
// (life_review:night:<day>, life_review:week:<day>), since the row kinds are a closed list in the stored table. Each kind keeps
// one row armed; when one runs, the next is armed after it.
export type MemoryReview = 'night' | 'week';
const NIGHT_MINUTE = 3 * 60;
const DAY_MS = 24 * 60 * 60_000;
const NOTES: Readonly<Record<MemoryReview, string>> = {
  night: 'The nightly memory pass: what the day taught Waldo, and joining it into the owner\'s map. Move it if the night is busy.',
  week: 'The weekly review of what Waldo knows. Move it to a quieter day, or skip a week, if that suits the owner better.',
};
const prefix = (which: MemoryReview) => `life_review:${which}:`;
export const reviewOf = (id: string): MemoryReview | null => id.startsWith(prefix('night')) ? 'night' : id.startsWith(prefix('week')) ? 'week' : null;

// The next one after `now`: the night pass at 03:00 in the owner's zone, the weekly review a week on.
export const armMemoryReview = async (jobs: Pick<LoopJobs, 'arm' | 'upcoming'>, which: MemoryReview, now: number, zone: string): Promise<void> => {
  if (jobs.upcoming(200).some(job => job.kind === 'life_review' && reviewOf(job.id) === which)) return;
  const tonight = zonedMinute(localDay(now, zone), NIGHT_MINUTE, zone);
  const due = which === 'week' ? now + 7 * DAY_MS : tonight > now ? tonight : zonedMinute(localDay(now + DAY_MS, zone), NIGHT_MINUTE, zone);
  await jobs.arm({ id: `${prefix(which)}${localDay(due, zone)}`, kind: 'life_review', due_at: due, set_by: 'baseline', note: NOTES[which] });
};
