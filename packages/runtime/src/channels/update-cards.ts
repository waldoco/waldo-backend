import { type MailLabelChange } from '../connectors/google';
import { CALENDAR_LAST_SEEN_TABLE_SCHEMA } from '../do-schema';
import { localIso } from './reminders';
import { passedSince } from './past-date';

const DAY_MS = 24 * 60 * 60_000;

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
const DELTA_SHOWN_KEPT_MS = 14 * DAY_MS;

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
  return {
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
    readAt(source: string): number | null { const value = state(`read:${source}`); return value === null ? null : Number(value); },
    // When any of an account's calendars was last read. With the delta reads each source keeps its own time, so an account with
    // none is not read yet; without them the one shared watermark is every account's.
    calendarReadAt(account: string): number | null {
      const read = (prefix: string) => sql.exec<{ at: number | null }>('SELECT max(CAST(value AS INTEGER)) AS at FROM watch_state WHERE substr(key, 1, ?) = ?', prefix.length, prefix).one().at;
      if (read('read:cal:') !== null) return read(`read:cal:${account}:`);
      return state('calendar_since') === null ? null : Number(state('calendar_since'));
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
    fold(upTo: number): void {
      sql.exec('UPDATE update_cards SET folded = 1 WHERE at <= ?', upTo);
    },
  };
};
export type UpdateBook = ReturnType<typeof updateBook>;

// A message is keyed by its id alone; an event by its id, with what the owner is shown of it as the version.
type DeltaKey = Readonly<{ key: string; version: string }>;
export const mailSource = (account: string) => `mail:${account}`;
export const calendarSource = (account: string, calendarId: string) => `cal:${account}:${calendarId}`;
