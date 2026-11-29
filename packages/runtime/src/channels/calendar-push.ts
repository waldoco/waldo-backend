import type { ScheduleEntry } from '@waldo/contracts';
import { BRIEF_SWEEP_ID } from './event-briefs';
import type { CalendarWatch } from '../connectors/google-push';

// The owner's older primary-only Calendar channel, from before each read calendar had its own. Nothing starts one now:
// per-account upkeep (calendar-watches) takes a live one over once, leaving this book empty. The KV key stays until the
// clean week; an owner who never had one reads null.
type Kv = Readonly<{ get<T>(key: string): T | undefined; delete(key: string): unknown }>;
type Stored = (CalendarWatch & Readonly<{ connection: string | null }>) | Readonly<{ failedAt: number }>;
const KEY = 'calendar_push';
const WAKE_GAP_MS = 60_000;

export const calendarPushBook = (kv: Kv) => ({
  handOver: (): (CalendarWatch & Readonly<{ connection: string | null }>) | null => {
    const stored = kv.get<Stored>(KEY) ?? null;
    if (!stored || 'failedAt' in stored) return null;
    kv.delete(KEY);
    return { channelId: stored.channelId, resourceId: stored.resourceId, expiration: stored.expiration, connection: stored.connection };
  },
});
export type CalendarPushBook = ReturnType<typeof calendarPushBook>;

type SweepScheduler = Readonly<{
  lookup(id: string): Readonly<{ state: 'absent' } | { state: 'entry'; entry: ScheduleEntry } | { state: 'unreadable' }>;
  pullForward(id: string, at: number): Promise<boolean>;
}>;

// No sweep means the owner turned these updates off or their zone is not confirmed yet: a push changes nothing then.
export const wakeBriefSweep = async (scheduler: SweepScheduler, now: number): Promise<boolean> => {
  const found = scheduler.lookup(BRIEF_SWEEP_ID);
  if (found.state !== 'entry' || found.entry.status !== 'armed') return false;
  return scheduler.pullForward(BRIEF_SWEEP_ID, Math.max(now, (found.entry.last_fired_at ?? -Infinity) + WAKE_GAP_MS));
};
