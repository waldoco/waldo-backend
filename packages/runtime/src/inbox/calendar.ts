import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import type { CalendarDeltaEvent, GoogleClient } from '../connectors/google';
import type { InboxPort } from './store';

// Every change on one calendar becomes an inbox fact, keyed on account, calendar, event and etag, so a new version of an
// event is a new fact and a redelivered push is a duplicate. The sync token moves only after a complete read. A delta too
// large to read (capped) is reported as a gap and the token is left where it was; the caller says so to the run rather
// than inventing what changed.
export type CalendarTokenBook = Readonly<{ get(account: string, calendarId: string): string | null; set(account: string, calendarId: string, token: string): void }>;
export type CalendarIngestOutcome = Readonly<{ state: 'read'; inserted: number; duplicates: number }> | Readonly<{ state: 'baseline' | 'rebased' }> | Readonly<{ state: 'gap' }>;

export const calendarFactInput = (account: string, calendarId: string, event: CalendarDeltaEvent, traceId?: string): InboxFactInput => {
  const starts = Date.parse(event.start);
  return {
    dedupe_key: inboxDedupeKey.calendar(account, calendarId, event.id, event.etag ?? event.created),
    occurred_at: Number.isFinite(starts) && starts > 0 ? starts : 0,
    ...(traceId ? { trace_id: traceId } : {}),
    body: {
      kind: 'calendar', account: account.toLowerCase(), calendar_id: calendarId, event_id: event.id,
      change: event.status === 'cancelled' ? 'cancelled' : 'updated', title: event.title.slice(0, 1024),
      starts_at: event.start ? event.start.slice(0, 40) : null, ends_at: event.end ? event.end.slice(0, 40) : null,
    },
  };
};

export const ingestCalendar = async (deps: Readonly<{
  account: string; calendarId: string; from: number; google: Required<Pick<GoogleClient, 'calendarDelta'>>; inbox: InboxPort; tokens: CalendarTokenBook; traceId?: string;
}>): Promise<CalendarIngestOutcome> => {
  const held = deps.tokens.get(deps.account, deps.calendarId);
  const found = await deps.google.calendarDelta(deps.calendarId, held, deps.from);
  if (found.state === 'capped') return { state: 'gap' };
  deps.tokens.set(deps.account, deps.calendarId, found.sync_token);
  if (found.state === 'rebased') return { state: held === null ? 'baseline' : 'rebased' };
  let inserted = 0, duplicates = 0;
  for (const event of found.events) deps.inbox.append(calendarFactInput(deps.account, deps.calendarId, event, deps.traceId)).state === 'inserted' ? inserted += 1 : duplicates += 1;
  return { state: 'read', inserted, duplicates };
};
