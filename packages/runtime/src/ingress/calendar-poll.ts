import type { CalendarWatchState } from '../connectors/google-push';
import { newTraceId, type IngressMessage } from './queue';

// The calendar safety poll under ONE_LOOP. Calendar pushes are the fast path; a calendar whose watch failed to start or
// renew, whose channel lapsed, or that never got a channel (watches off, no push origin), sends none. Every
// CALENDAR_POLL_EVERY_MS this hands each such calendar the owner reads, and only those,
// to the same calendar converter a push reaches. The read starts at the calendar's own sync token, so a poll that finds
// nothing new appends nothing, and one that overlaps a push is absorbed by the inbox dedupe keys.
export const CALENDAR_POLL_EVERY_MS = 6 * 3_600_000;
export const CALENDAR_POLL_KEY = 'inbox_calendar_poll_at_v1';

export type WatchedCalendar = Readonly<{ account: string; calendarId: string; state: CalendarWatchState | null }>;

// Unwatched: no channel was ever recorded. Failing: a start or renewal failed (the book reports failedAt for both). Lapsed: a
// live channel past its expiration.
export const needsPoll = (state: CalendarWatchState | null, now: number): boolean =>
  state === null || 'failedAt' in state || state.expiration <= now;

export type CalendarPollDeps = Readonly<{
  doName: string;
  calendars: readonly WatchedCalendar[];
  lastPolledAt: number | null;
  now: number;
  append(messages: readonly IngressMessage[]): Promise<unknown>;
  markPolled(at: number): void;
}>;

export const calendarSafetyPoll = async (deps: CalendarPollDeps): Promise<number> => {
  if (deps.lastPolledAt !== null && deps.now - deps.lastPolledAt < CALENDAR_POLL_EVERY_MS) return 0;
  const slot = Math.floor(deps.now / CALENDAR_POLL_EVERY_MS);
  const messages: IngressMessage[] = deps.calendars.filter(calendar => needsPoll(calendar.state, deps.now)).map(calendar => ({
    v: 1, trace_id: newTraceId(), do_name: deps.doName, source: 'gcal', dedupe_key: `gcal_poll:${calendar.account}:${calendar.calendarId}:${slot}`.slice(0, 512),
    received_at: deps.now, payload: { poll: true, account: calendar.account, calendar_id: calendar.calendarId } }));
  if (messages.length) await deps.append(messages);
  deps.markPolled(deps.now);
  return messages.length;
};
