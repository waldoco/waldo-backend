// How long a calendar change the owner approved can be undone.
export const UNDO_WINDOW_MS = 10 * 60_000;
// A standing grant's own block stays undoable until it would have started, and at most this long.
export const GRANT_UNDO_MAX_MS = 24 * 60 * 60_000;

// A change only to the owner's own primary calendar that reaches no one else: a day plan's blocks, a new event with no guests,
// or a move or cancel of an event read before the change and found with none. It is the owner's own thing and can be put
// back, so it runs with no card in any run, whoever started it and whatever it read (ADR-0090 D1); a cancel also needs an
// undo, which the desk checks.
// A move that keeps the event where it was (both times read before the change), so it only renames it or sets its notes.
const instant = (a: string, b: string) => a === b || Date.parse(a) === Date.parse(b);
export const sameSlot = (p: Readonly<{ action: string; start?: string; end?: string; seen_start?: string; seen_end?: string }>): boolean =>
  p.action === 'move' && p.seen_start !== undefined && p.seen_end !== undefined && instant(p.seen_start, p.start!) && instant(p.seen_end, p.end!);
// The connector's options for a move or its undo: the calendar and emailing choice, with the title and notes it writes, if any.
// No edit sends the target as it was, so a plain move keeps its intent bytes.
export const moveOptions = <T extends object>(target: T | undefined, edits: Readonly<{ title?: string; description?: string }>) =>
  edits.title === undefined && edits.description === undefined ? target
    : { ...target, ...(edits.title ? { title: edits.title } : {}), ...(edits.description !== undefined ? { description: edits.description } : {}) };

export type OwnCalendarChange = Readonly<{ action?: string; calendar_id?: string; attendees?: readonly string[]; seen_etag?: string; seen_guests?: number }>;
export const ownCalendarOnly = (kind: string, payloadJson: string): boolean => {
  if (kind === 'calendar_plan') return true;
  if (kind !== 'calendar_change') return false;
  const p = JSON.parse(payloadJson) as OwnCalendarChange;
  if (p.calendar_id !== undefined && p.calendar_id !== 'primary') return false;
  return p.action === 'create' ? !p.attendees?.length : p.seen_etag !== undefined && !p.seen_guests;
};

// When undo closes for a calendar change that is done. A standing grant's block: when it would have started, at most a day.
// A change that ran with no card (the owner's own change that reaches no one, or one they asked for): the same, and never less
// than the desk's window, since the owner often reads the receipt of a change Waldo made on its own hours later. Anything
// else keeps the desk's window (undefined).
export const calendarUndoUntil = (how: Readonly<{ grant: boolean; noCard: boolean }>, startsAt: string | undefined, now: number): number | undefined => {
  if (!how.grant && !how.noCard) return undefined;
  const start = startsAt === undefined ? Number.NaN : Date.parse(startsAt);
  if (how.grant) return Math.min(start, now + GRANT_UNDO_MAX_MS);
  return Math.max(now + UNDO_WINDOW_MS, Number.isFinite(start) ? Math.min(start, now + GRANT_UNDO_MAX_MS) : 0);
};
