import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import type { CalendarDeltaEvent, GoogleClient } from '../connectors/google';
import type { InboxPort } from './store';

// Every change on one calendar becomes an inbox fact, keyed on account, calendar, event and etag (Google's version of the event,
// which moves whenever `updated` does), so a new version of an event is a new fact and a redelivered push is a duplicate. Each
// fact says what happened against the event's last fact: created, moved (with the times it had), updated or cancelled, and
// whether the event is a block Waldo placed. This is the only writer of the Calendar sync token, which moves only after a
// complete read. A delta too large to read (capped) is reported as a gap and the token is left where it was. An expired token
// (410) is re-read in full: an event already held is written only as a new version, and an event never seen only when it
// changed after the last read, so a resync adds no duplicates and does not replay the whole calendar.
export type CalendarTokenBook = Readonly<{
  get(account: string, calendarId: string): string | null; set(account: string, calendarId: string, token: string): void;
  // When the calendar was last read in full; without it a resync writes only new versions of events already held.
  readAt?(account: string, calendarId: string): number | null; markRead?(account: string, calendarId: string, at: number): void;
}>;
export type CalendarIngestOutcome = Readonly<{ state: 'read'; inserted: number; duplicates: number }> | Readonly<{ state: 'baseline' | 'rebased' }> | Readonly<{ state: 'gap' }>;

// Created means first seen and never edited since it was made; Google stamps both within moments of each other.
const FRESH_MS = 60_000;
const eventPrefix = (account: string, calendarId: string, eventId: string) => inboxDedupeKey.calendar(account, calendarId, eventId, '');
type Prior = Readonly<{ change: string; starts_at: string | null; ends_at: string | null }> | null;

const changeOf = (event: CalendarDeltaEvent, prior: Prior): Readonly<{ change: 'created' | 'updated' | 'moved' | 'cancelled'; previous?: Prior }> => {
  // A cancelled event carries the times it last had, since a cancellation's own times may be empty.
  if (event.status === 'cancelled') return prior && prior.change !== 'cancelled' ? { change: 'cancelled', previous: prior } : { change: 'cancelled' };
  if (prior && prior.change !== 'cancelled') {
    const moved = prior.starts_at !== (event.start ? event.start.slice(0, 40) : null) || prior.ends_at !== (event.end ? event.end.slice(0, 40) : null);
    return moved ? { change: 'moved', previous: prior } : { change: 'updated' };
  }
  const made = Date.parse(event.created), edited = Date.parse(event.updated ?? '');
  return { change: !prior && Number.isFinite(made) && Number.isFinite(edited) && Math.abs(edited - made) <= FRESH_MS ? 'created' : 'updated' };
};

export const calendarFactInput = (account: string, calendarId: string, event: CalendarDeltaEvent, traceId?: string, prior: Prior = null): InboxFactInput => {
  const starts = Date.parse(event.start);
  const { change, previous } = changeOf(event, prior);
  return {
    dedupe_key: inboxDedupeKey.calendar(account, calendarId, event.id, event.etag ?? event.created),
    occurred_at: Number.isFinite(starts) && starts > 0 ? starts : 0,
    ...(traceId ? { trace_id: traceId } : {}),
    body: {
      kind: 'calendar', account: account.toLowerCase(), calendar_id: calendarId, event_id: event.id, change,
      title: event.title.slice(0, 8_192), // fence: schema (only a title past the fact's bound)
      starts_at: event.start ? event.start.slice(0, 40) : null, ends_at: event.end ? event.end.slice(0, 40) : null,
      ...(previous ? { previous_starts_at: previous.starts_at, previous_ends_at: previous.ends_at } : {}),
      ...(event.waldo_block ? { waldo_block: event.waldo_block } : {}),
    },
  };
};

export const ingestCalendar = async (deps: Readonly<{
  account: string; calendarId: string; from: number; now?: number; google: Required<Pick<GoogleClient, 'calendarDelta'>>; inbox: InboxPort; tokens: CalendarTokenBook; traceId?: string;
}>): Promise<CalendarIngestOutcome> => {
  const held = deps.tokens.get(deps.account, deps.calendarId);
  const lastRead = deps.tokens.readAt?.(deps.account, deps.calendarId) ?? null, readAt = deps.now ?? Date.now();
  const found = await deps.google.calendarDelta(deps.calendarId, held, deps.from);
  if (found.state === 'capped') return { state: 'gap' };
  const resync = found.state === 'rebased' && held !== null ? found.resync ?? null : null;
  let inserted = 0, duplicates = 0;
  for (const event of found.state === 'delta' ? found.events : resync ?? []) {
    const last = deps.inbox.lastWithPrefix(eventPrefix(deps.account, deps.calendarId, event.id));
    const prior = last?.body?.kind === 'calendar' ? last.body : null;
    if (resync && !last && !(lastRead !== null && Date.parse(event.updated ?? '') > lastRead)) continue;
    deps.inbox.append(calendarFactInput(deps.account, deps.calendarId, event, deps.traceId, prior)).state === 'inserted' ? inserted += 1 : duplicates += 1;
  }
  deps.tokens.set(deps.account, deps.calendarId, found.sync_token);
  deps.tokens.markRead?.(deps.account, deps.calendarId, readAt);
  if (found.state === 'rebased' && !resync) return { state: held === null ? 'baseline' : 'rebased' };
  return { state: 'read', inserted, duplicates };
};
