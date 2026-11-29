import { type CalendarItem, type GoogleClient, type MailLabelChange } from '../connectors/google';
import { CALENDAR_LAST_SEEN_TABLE_SCHEMA } from '../do-schema';
import { localDayWindow } from '../health/scores/time';
import { localIso } from './reminders';
import { passedSince } from './past-date';

const DAY_MS = 24 * 60 * 60_000;
const LAST_SEEN_KEPT_MS = 14 * DAY_MS;

type Sql = Pick<SqlStorage, 'exec'>;
type WatchKey = 'calendar_since' | 'mail_since';
// What a calendar change was before it, from what the sweep last saw of the event: never its title, only whether that changed.
export const changeDetail = (change: Change): string => `${change.detail}${change.before ? ` (before: ${JSON.stringify(change.before)})` : ''}`;
// With now, a calendar change to an event that has already ended says so, so a record still waiting for a card reads as past.
const eventEnded = (change: Change, now: number): string => {
  if (change.source !== 'calendar') return '';
  let end: unknown;
  try { end = (JSON.parse(change.detail) as { end?: unknown }).end; } catch { return ''; }
  const passed = typeof end === 'string' ? passedSince(Date.parse(end), now) : '';
  return passed ? ` [event ended: ${passed}]` : '';
};
export const changeLines = (changes: readonly Change[], now?: number): string => changes.map((change) => `- ${change.source} ${change.kind}: ${changeDetail(change)}${change.source_ref ? ` [source_ref ${change.source_ref}]` : ''}${now === undefined ? '' : eventEnded(change, now)}`).join('\n');

export type ChangeBefore = Readonly<{ start: string; end: string; all_day: boolean; title_changed: boolean; attendees?: number }>;
// ref: the event or message a reader opens the change by.
// read, archived, starred: what the owner did with a mail already seen. more: how many new mails one read left unopened.
// uid: a calendar event's iCal UID, kept beside the detail (never shown), so a phone change and a Google change to the same
// meeting in one batch are said once.
export type Change = Readonly<{ source: 'calendar' | 'mail'; kind: 'added' | 'changed' | 'cancelled' | 'new' | MailLabelChange['change'] | 'more'; detail: string; source_message_id?: string; source_ref?: string; ref?: string; before?: ChangeBefore; uid?: string }>;
// What the owner did with a mail is context for a judgment, never the reason for one.
export const CONTEXT_KINDS: readonly Change['kind'][] = ['read', 'archived', 'starred'];
// A cursor that moved between the read and its write: the write is rolled back and the next tick reads again.
export class CursorMovedError extends Error { constructor() { super('cursor_moved'); this.name = 'CursorMovedError'; } }
const DELTA_SHOWN_KEPT_MS = 14 * DAY_MS;
// An event as the sweep last saw it.
type SeenEvent = Readonly<{ event_id: string; start: string; end: string; all_day: boolean; title_digest: string; attendees?: number }>;

// Why a batch waited: the sweep's gate before any judgment, or the hold on the triage turn's tell. The owner turning follow-ups
// off is a choice, not a wait, and is never held.
export type HeldCode = 'quiet' | 'window' | 'closed' | 'volume' | 'budget' | 'cooldown' | 'question' | 'consent';
const HELD_WORDS: Readonly<Record<HeldCode, string>> = {
  quiet: 'quiet hours', window: 'the owner\'s chat could not take a message', closed: 'the owner\'s day had closed', volume: 'the owner chose low volume',
  budget: 'the day\'s budget for unasked messages was spent', cooldown: 'too soon after the last unasked message', question: 'a question to the owner was waiting', consent: 'no consent to reach out',
};
export const heldWhen = (at: number, code: HeldCode | null, timezone: string): string => `held at ${localIso(at, timezone)}${code ? `, ${HELD_WORDS[code]}` : ''}`;
export type HeldRow = Readonly<{ id: number; heldAt: number; code: HeldCode | null; changes: readonly Change[] }>;
type HeldStored = { id: number; held_at: number; held_code: HeldCode | null; changes: string };
const heldRows = (rows: readonly HeldStored[]): readonly HeldRow[] =>
  rows.map(row => ({ id: row.id, heldAt: row.held_at, code: row.held_code, changes: JSON.parse(row.changes) as Change[] }));

export const updateBook = (sql: Sql) => {
  sql.exec('CREATE TABLE IF NOT EXISTS observed_mail (source_ref TEXT PRIMARY KEY, thread_id TEXT NOT NULL, observed_at INTEGER NOT NULL, message_id TEXT NOT NULL, judged INTEGER NOT NULL DEFAULT 0, update_id INTEGER, attached INTEGER NOT NULL DEFAULT 0)');
  sql.exec('CREATE TABLE IF NOT EXISTS watch_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec(`CREATE TABLE IF NOT EXISTS update_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, day TEXT NOT NULL, changes TEXT NOT NULL,
    text TEXT, pushed INTEGER NOT NULL DEFAULT 0, folded INTEGER NOT NULL DEFAULT 0)`);
  try {
    sql.exec('ALTER TABLE update_cards ADD COLUMN feedback TEXT');
  } catch {
    // column already exists
  }
  // When the card reached the owner, and the Main chat row it became when that was the app: an id and a time, never text.
  const columns = new Set(sql.exec<{ name: string }>('PRAGMA table_info(update_cards)').toArray().map(column => column.name));
  if (!columns.has('delivered_at')) sql.exec('ALTER TABLE update_cards ADD COLUMN delivered_at INTEGER');
  if (!columns.has('app_row')) sql.exec('ALTER TABLE update_cards ADD COLUMN app_row TEXT');
  // A batch that waited because Waldo could not reach the owner: when it was first held and why, as a code, never text; and
  // the record whose job took it to be judged again. A fold settles it, as it settles any row.
  if (!columns.has('held_at')) sql.exec('ALTER TABLE update_cards ADD COLUMN held_at INTEGER');
  if (!columns.has('held_code')) sql.exec('ALTER TABLE update_cards ADD COLUMN held_code TEXT');
  if (!columns.has('raise_record')) sql.exec('ALTER TABLE update_cards ADD COLUMN raise_record INTEGER');
  for (const statement of CALENDAR_LAST_SEEN_TABLE_SCHEMA) sql.exec(statement);
  // What the delta reads last reported of each message and event: a message once, an event as the version last shown, so an
  // overlap is reported once and a change back to an earlier version is news again.
  sql.exec('CREATE TABLE IF NOT EXISTS google_delta_shown (key TEXT PRIMARY KEY, version TEXT NOT NULL, shown_at INTEGER NOT NULL)');
  const state = (key: string) => sql.exec<{ value: string }>('SELECT value FROM watch_state WHERE key = ?', key).toArray()[0]?.value ?? null;
  const setState = (key: string, value: string) => sql.exec('INSERT INTO watch_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
  // The triage turn's interrupts on one owner-local day: how many, and when the last went (whatever its day, for the cooldown).
  const interrupts = (day: string): Readonly<{ count: number; last: number | null }> => {
    const stored = state('triage_interrupts');
    const parsed = stored === null ? null : JSON.parse(stored) as { day: string; count: number; last: number };
    return parsed?.day === day ? { count: parsed.count, last: parsed.last } : { count: 0, last: parsed?.last ?? null };
  };
  return {
    observeMail(source_ref: string, thread_id: string, at: number, message_id = source_ref): void {
      sql.exec('INSERT INTO observed_mail (source_ref, thread_id, observed_at, message_id) VALUES (?, ?, ?, ?) ON CONFLICT (source_ref) DO UPDATE SET observed_at = excluded.observed_at, message_id = excluded.message_id, judged = 0, update_id = NULL WHERE observed_mail.message_id != excluded.message_id AND observed_mail.observed_at <= excluded.observed_at', source_ref, thread_id, at, message_id);
    },
    pendingMail(): readonly Change[] {
      return sql.exec<{ source_ref: string; detail: string; source_message_id: string }>(`SELECT m.source_ref, json_extract(j.value, '$.detail') AS detail, m.message_id AS source_message_id
        FROM observed_mail m JOIN update_cards c ON c.id = m.update_id, json_each(c.changes) j
        WHERE m.judged = 0 AND json_extract(j.value, '$.source_ref') = m.source_ref AND json_extract(j.value, '$.source_message_id') = m.message_id
        ORDER BY m.observed_at LIMIT 3`).toArray().map(row => ({ source: 'mail', kind: 'new', ...row }));
    },
    judgedMail(changes: readonly Change[]): void {
      for (const change of changes) if (change.source_ref) sql.exec('UPDATE observed_mail SET judged = 1 WHERE source_ref = ? AND message_id = ?', change.source_ref, change.source_message_id ?? change.source_ref);
    },
    // A sweep job's changes: the new ones it recorded (mail with a source comes back through its pending row instead), and
    // the pending mail among its refs recorded no later than it. Mail recorded after the job was written is not the job's.
    jobChanges(recordId: number, refs: readonly string[]): readonly Change[] {
      const own = sql.exec<{ changes: string }>('SELECT changes FROM update_cards WHERE id = ?', recordId).toArray()[0];
      const changes = own ? (JSON.parse(own.changes) as Change[]).filter(change => !(change.source === 'mail' && change.source_ref)) : [];
      if (!refs.length) return changes;
      return [...changes, ...sql.exec<{ source_ref: string; detail: string; source_message_id: string }>(`SELECT m.source_ref, json_extract(j.value, '$.detail') AS detail, m.message_id AS source_message_id
        FROM observed_mail m JOIN update_cards c ON c.id = m.update_id, json_each(c.changes) j
        WHERE m.judged = 0 AND m.update_id <= ? AND m.source_ref IN (${refs.map(() => '?').join(', ')})
          AND json_extract(j.value, '$.source_ref') = m.source_ref AND json_extract(j.value, '$.source_message_id') = m.message_id
        ORDER BY m.observed_at`, recordId, ...refs).toArray().map((row): Change => ({ source: 'mail', kind: 'new', ...row }))];
    },
    // The newest record; a run that reads every unfolded record now has read the mail of every record up to it.
    lastRecord(): number {
      return sql.exec<{ id: number | null }>('SELECT MAX(id) AS id FROM update_cards').one().id ?? 0;
    },
    // The job judged its pending mail, by the same bound.
    judgedJob(recordId: number, refs: readonly string[]): void {
      if (refs.length) sql.exec(`UPDATE observed_mail SET judged = 1 WHERE judged = 0 AND update_id <= ? AND source_ref IN (${refs.map(() => '?').join(', ')})`, recordId, ...refs);
    },
    pruneMail(now: number): void {
      sql.exec('DELETE FROM observed_mail WHERE attached = 0 AND observed_at < ?', now - 7 * DAY_MS);
    },
    since(key: WatchKey): number | null {
      const value = state(key);
      return value === null ? null : Number(value);
    },
    mark(key: WatchKey, now: number): void {
      setState(key, String(now));
    },
    // Each delta source ('mail:<account>', 'cal:<account>:<calendar>'): its cursor (a history id or a sync token), when it was
    // last read, and the push waiting on it (when the push came).
    cursor(source: string): string | null { return state(`cursor:${source}`); },
    moveCursor(source: string, from: string | null, to: string): void {
      if (state(`cursor:${source}`) !== from) throw new CursorMovedError();
      setState(`cursor:${source}`, to);
    },
    readAt(source: string): number | null { const value = state(`read:${source}`); return value === null ? null : Number(value); },
    // When any of an account's calendars was last read. With the delta reads each source keeps its own time, so an account with
    // none is not read yet; without them the one shared watermark is every account's.
    calendarReadAt(account: string): number | null {
      const read = (prefix: string) => sql.exec<{ at: number | null }>('SELECT max(CAST(value AS INTEGER)) AS at FROM watch_state WHERE substr(key, 1, ?) = ?', prefix.length, prefix).one().at;
      if (read('read:cal:') !== null) return read(`read:cal:${account}:`);
      return state('calendar_since') === null ? null : Number(state('calendar_since'));
    },
    pendingAt(source: string): string | null { return state(`pending:${source}`); },
    pend(source: string, at: number): void { setState(`pending:${source}`, String(at)); },
    sourceDue(source: string, now: number): boolean {
      const read = state(`read:${source}`);
      return read === null || state(`pending:${source}`) !== null || now - Number(read) >= SOURCE_POLL_MS;
    },
    // A push that came while the read ran is still waiting: only the one the read began with is cleared.
    markRead(source: string, at: number, pending: string | null): void {
      setState(`read:${source}`, String(at));
      if (pending !== null) sql.exec('DELETE FROM watch_state WHERE key = ? AND value = ?', `pending:${source}`, pending);
    },
    // Forgets a source: a calendar no longer read, or each source of an account the owner disconnected.
    dropSource(source: string): void {
      for (const kind of ['cursor', 'read', 'pending']) sql.exec('DELETE FROM watch_state WHERE key = ?', `${kind}:${source}`);
    },
    dropAccount(account: string): void {
      for (const kind of ['cursor', 'read', 'pending']) {
        sql.exec('DELETE FROM watch_state WHERE key = ?', `${kind}:${mailSource(account)}`);
        sql.exec('DELETE FROM watch_state WHERE substr(key, 1, ?) = ?', `${kind}:cal:${account}:`.length, `${kind}:cal:${account}:`);
      }
    },
    // Keeps each key's version as shown, and answers which keys are news: never shown, or shown as another version.
    // A version read again keeps its row fresh, so it does not age out while it is still being read.
    shown(keys: readonly DeltaKey[], at: number): ReadonlySet<string> {
      const fresh = new Set(keys.filter(({ key, version }) => {
        const was = sql.exec<{ version: string }>('SELECT version FROM google_delta_shown WHERE key = ?', key).toArray()[0]?.version;
        sql.exec('INSERT INTO google_delta_shown (key, version, shown_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET version = excluded.version, shown_at = excluded.shown_at', key, version, at);
        return was !== version;
      }).map(({ key }) => key));
      sql.exec('DELETE FROM google_delta_shown WHERE shown_at < ?', at - DELTA_SHOWN_KEPT_MS);
      return fresh;
    },
    seen(key: string): boolean { return sql.exec('SELECT 1 FROM google_delta_shown WHERE key = ?', key).toArray().length > 0; },
    // What a mail was when it was recorded: its detail, read back to say which mail the owner read, archived or starred.
    mailDetail(messageId: string): string | null {
      return sql.exec<{ detail: string }>(`SELECT json_extract(j.value, '$.detail') AS detail FROM update_cards c, json_each(c.changes) j
        WHERE json_extract(j.value, '$.source') = 'mail' AND json_extract(j.value, '$.kind') = 'new'
          AND (json_extract(j.value, '$.ref') = ? OR json_extract(j.value, '$.source_message_id') = ?) ORDER BY c.id DESC LIMIT 1`, `message:${messageId}`, messageId).toArray()[0]?.detail ?? null;
    },
    record(day: string, at: number, changes: readonly Change[], text: string | null): number {
      const id = sql.exec<{ id: number }>('INSERT INTO update_cards (at, day, changes, text, pushed) VALUES (?, ?, ?, ?, ?) RETURNING id', at, day, JSON.stringify(changes), text, text === null ? 0 : 1).one().id;
      for (const change of changes) if (change.source_ref) sql.exec('UPDATE observed_mail SET update_id = ? WHERE source_ref = ? AND message_id = ? AND update_id IS NULL', id, change.source_ref, change.source_message_id ?? change.source_ref);
      return id;
    },
    // A raise's tell reached the owner: the held batches it carried are told, so the next day card does not carry them again.
    pushed(id: number, text: string, at: number): void {
      sql.exec('UPDATE update_cards SET text = ?, pushed = 1, delivered_at = ? WHERE id = ?', text, at, id);
      sql.exec('UPDATE update_cards SET folded = 1 WHERE raise_record = ? AND held_at IS NULL', id);
    },
    linked(id: number, appRow: string): void { sql.exec('UPDATE update_cards SET app_row = ? WHERE id = ?', appRow, id); },
    // The update cards delivered on one local day, newest first. A card delivered before delivery times were kept is not listed.
    delivered(day: string): readonly Readonly<{ app_row: string | null; delivered_at: number }>[] {
      return sql.exec<{ app_row: string | null; delivered_at: number }>(
        'SELECT app_row, delivered_at FROM update_cards WHERE day = ? AND delivered_at IS NOT NULL ORDER BY delivered_at DESC, id DESC', day,
      ).toArray();
    },
    rate(id: number, feedback: 'useful' | 'not useful'): boolean {
      return sql.exec('UPDATE update_cards SET feedback = ? WHERE id = ? AND pushed = 1 RETURNING id', feedback, id).toArray().length > 0;
    },
    feedback(limit = 8): string {
      return sql.exec<{ text: string; feedback: string }>('SELECT text, feedback FROM update_cards WHERE feedback IS NOT NULL ORDER BY at DESC LIMIT ?', limit).toArray()
        .map((row) => `- ${row.feedback}: ${row.text.replace(/\n/g, ' ')}`).join('\n');
    },
    // A row a sweep job wrote with no new changes of its own (it judged earlier mail) and that sent nothing says nothing.
    unfolded(timezone: string, now?: number): string {
      return sql.exec<{ at: number; changes: string; text: string | null; held_at: number | null; held_code: HeldCode | null }>("SELECT at, changes, text, held_at, held_code FROM update_cards WHERE folded = 0 AND (text IS NOT NULL OR changes != '[]') ORDER BY at").toArray()
        .map((row) => `[${localIso(row.at, timezone)}] ${row.text ? `sent as update: ${row.text.replace(/\n/g, ' ')}` : row.held_at !== null ? `${heldWhen(row.held_at, row.held_code, timezone)}: not yet told` : 'not sent'}\n${changeLines(JSON.parse(row.changes) as Change[], now)}`)
        .join('\n');
    },
    // Marks a recorded batch held, keeping the first time it was; a row with no changes of its own holds nothing.
    hold(id: number, code: HeldCode, at: number): void {
      sql.exec("UPDATE update_cards SET held_at = COALESCE(held_at, ?), held_code = ? WHERE id = ? AND changes != '[]'", at, code, id);
    },
    // The held batches still waiting, oldest first, and the sweep record whose job takes them: it names them until they settle.
    held(limit: number): readonly HeldRow[] {
      return heldRows(sql.exec<HeldStored>('SELECT id, held_at, held_code, changes FROM update_cards WHERE held_at IS NOT NULL AND folded = 0 ORDER BY at LIMIT ?', limit).toArray());
    },
    take(ids: readonly number[], recordId: number): void {
      for (const id of ids) sql.exec('UPDATE update_cards SET raise_record = ? WHERE id = ?', recordId, id);
    },
    heldFor(recordId: number): readonly HeldRow[] {
      return heldRows(sql.exec<HeldStored>('SELECT id, held_at, held_code, changes FROM update_cards WHERE raise_record = ? AND held_at IS NOT NULL AND folded = 0 ORDER BY at', recordId).toArray());
    },
    // The judgment ran: the batches it took wait no longer. fold: it reached the owner or was judged not worth it, so the next
    // day card does not carry it either; otherwise it stays for that card, as any unsent change does. They keep the record that
    // took them, so a tell from it folds them once delivered.
    release(recordId: number, fold: boolean): void {
      sql.exec('UPDATE update_cards SET held_at = NULL, held_code = NULL, folded = CASE WHEN ? THEN 1 ELSE folded END WHERE raise_record = ? AND held_at IS NOT NULL', fold ? 1 : 0, recordId);
    },
    // The rows recorded after `at`, oldest first, read without folding them: the nightly source pass keeps its own mark.
    recordedAfter(at: number, limit: number): readonly Readonly<{ at: number; changes: readonly Change[] }>[] {
      return sql.exec<{ at: number; changes: string }>("SELECT at, changes FROM update_cards WHERE at > ? AND changes != '[]' ORDER BY at LIMIT ?", at, limit).toArray()
        .map((row) => ({ at: row.at, changes: JSON.parse(row.changes) as Change[] }));
    },
    // Whether the owner's day moved after `at` for a meeting with `people`: a calendar change that touches `day`, or new mail
    // from one of them. Other mail leaves the meeting as it was judged.
    changedSince(at: number, day: string, timezone: string, people: readonly string[]): boolean {
      const senders = new Set(people.map(person => person.toLowerCase()));
      // The address in a From header, "Name <address>" or the bare address, compared whole.
      const senderOf = (from: unknown) => { const header = String(from ?? '').trim(); return (/<([^<>]+)>$/.exec(header)?.[1] ?? header).trim().toLowerCase(); };
      return sql.exec<{ changes: string }>("SELECT changes FROM update_cards WHERE at > ? AND changes != '[]' ORDER BY at LIMIT 50", at).toArray()
        .some(row => (JSON.parse(row.changes) as Change[]).some(change => change.source === 'mail'
          ? senders.has(senderOf((JSON.parse(change.detail) as { from?: unknown }).from))
          : touchesDay(change, day, timezone)));
    },
    // The triage turn chose to note this batch only: the next main card does not carry it.
    noted(recordId: number): void { sql.exec('UPDATE update_cards SET folded = 1 WHERE id = ?', recordId); },
    interrupts,
    interrupted(day: string, at: number): void {
      setState('triage_interrupts', JSON.stringify({ day, count: interrupts(day).count + 1, last: at }));
    },
    fold(upTo: number): void {
      sql.exec('UPDATE update_cards SET folded = 1 WHERE at <= ?', upTo);
    },
    // The last-seen events are read in full once per owner day, and kept up to date from every change in between.
    seedDue(day: string): boolean { return state('calendar_seen_day') !== day; },
    lastSeen(eventId: string): SeenEvent | null {
      const row = sql.exec<{ start_at: string; end_at: string; all_day: number; title_digest: string; attendees: number | null }>(
        'SELECT start_at, end_at, all_day, title_digest, attendees FROM calendar_last_seen WHERE event_id = ?', eventId).toArray()[0];
      return row ? { event_id: eventId, start: row.start_at, end: row.end_at, all_day: row.all_day === 1, title_digest: row.title_digest, ...(row.attendees === null ? {} : { attendees: row.attendees }) } : null;
    },
    see(event: SeenEvent, at: number): void {
      sql.exec(`INSERT INTO calendar_last_seen (event_id, start_at, end_at, all_day, title_digest, attendees, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (event_id) DO UPDATE SET start_at = excluded.start_at, end_at = excluded.end_at, all_day = excluded.all_day,
          title_digest = excluded.title_digest, attendees = excluded.attendees, seen_at = excluded.seen_at`,
        event.event_id, event.start, event.end, event.all_day ? 1 : 0, event.title_digest, event.attendees ?? null, at);
    },
    unsee(eventId: string): void { sql.exec('DELETE FROM calendar_last_seen WHERE event_id = ?', eventId); },
    // Every event as last seen, times and how many attend only (the owner turn's now frame), and the owner day the calendar was
    // last read in full, or null when it never was.
    seenTimes: (): readonly Readonly<{ start: string; end: string; all_day: boolean; attendees?: number }>[] =>
      sql.exec<{ start_at: string; end_at: string; all_day: number; attendees: number | null }>('SELECT start_at, end_at, all_day, attendees FROM calendar_last_seen').toArray()
        .map((row) => ({ start: row.start_at, end: row.end_at, all_day: row.all_day === 1, ...(row.attendees === null ? {} : { attendees: row.attendees }) })),
    seenDay: (): string | null => state('calendar_seen_day'),
    seeded(day: string, now: number): void {
      setState('calendar_seen_day', day);
      sql.exec('DELETE FROM calendar_last_seen WHERE seen_at < ?', now - LAST_SEEN_KEPT_MS);
    },
  };
};
export type UpdateBook = ReturnType<typeof updateBook>;

// Whether a change can move the owner's load on one local day: a calendar event that overlaps that day, or one Google
// returned without times (a cancelled event comes back without them, so it may have been that day's).
// A moved event touches the day it left as well as the one it moved to.
export const touchesDay = (change: Change, day: string, timezone: string): boolean => {
  if (change.source !== 'calendar') return false;
  const event = JSON.parse(change.detail) as Partial<Pick<CalendarItem, 'start' | 'end' | 'all_day'>> & Readonly<{ series?: true }>;
  if (event.series || (change.before && occupies(change.before, day, timezone))) return true;
  if (!event.start || !event.end) return !change.before;
  return occupies({ start: event.start, end: event.end, all_day: event.all_day ?? false }, day, timezone);
};
const occupies = (event: Readonly<{ start: string; end: string; all_day: boolean }>, day: string, timezone: string): boolean => {
  if (event.all_day) return event.start.slice(0, 10) <= day && day < event.end.slice(0, 10);
  const start = Date.parse(event.start), end = Date.parse(event.end), window = localDayWindow(day, timezone);
  return !Number.isFinite(start) || !Number.isFinite(end) || (start < window.end && end > window.start);
};

// A message is keyed by its id alone; an event by its id, with what the owner is shown of it as the version.
type DeltaKey = Readonly<{ key: string; version: string }>;
// What a delta read did, as a bounded code for logs: never an id, an address or a calendar name.
export type DeltaCode = `${'mail' | 'calendar'}_${'baseline' | 'rebased' | 'capped' | 'delta_failed' | 'read_failed'}`;
// One connected Google account the delta reads: its client, the calendars it reads by Google id, and whether its mail is read.
// Cursors, read times and waiting pushes are kept per source, so no two accounts share one.
export type DeltaAccount = Readonly<{ id: string; email: string; google: DeltaGoogle; calendars: readonly string[]; mail: boolean }>;
// followups: the address a mail follow-up reads its thread through. Mail from another account is never a follow-up source,
// since its thread would be read in the wrong mailbox.
export type DeltaSource = Readonly<{ accounts: readonly DeltaAccount[]; followups?: string }>;
type DeltaGoogle = Pick<GoogleClient, 'newMail' | 'mailDelta' | 'calendarDelta' | 'changedEventsPage'>;
export const mailSource = (account: string) => `mail:${account}`;
export const calendarSource = (account: string, calendarId: string) => `cal:${account}:${calendarId}`;
// A source no push woke is read on the poll, at most this often; a push marks it to be read on the next tick.
export const SOURCE_POLL_MS = 9 * 60_000;
