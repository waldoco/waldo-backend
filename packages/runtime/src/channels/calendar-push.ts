import type { CalendarWatch } from '../connectors/google-push';

// The owner's older primary-only Calendar channel, from before each read calendar had its own. Nothing starts one now:
// per-account upkeep (calendar-watches) takes a live one over once, leaving this book empty. The KV key stays until the
// clean week; an owner who never had one reads null.
type Kv = Readonly<{ get<T>(key: string): T | undefined; delete(key: string): unknown }>;
type Stored = (CalendarWatch & Readonly<{ connection: string | null }>) | Readonly<{ failedAt: number }>;
const KEY = 'calendar_push';

export const calendarPushBook = (kv: Kv) => ({
  handOver: (): (CalendarWatch & Readonly<{ connection: string | null }>) | null => {
    const stored = kv.get<Stored>(KEY) ?? null;
    if (!stored || 'failedAt' in stored) return null;
    kv.delete(KEY);
    return { channelId: stored.channelId, resourceId: stored.resourceId, expiration: stored.expiration, connection: stored.connection };
  },
});
export type CalendarPushBook = ReturnType<typeof calendarPushBook>;
