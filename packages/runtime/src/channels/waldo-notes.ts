import { holdsIn } from '../memory/forget-guard';
import { linesOf, memoryFiles, type MemoryFiles, type MemoryLine } from '../memory/memory-files';
import { STANDING_GOAL_LINES } from '../onboarding/know-the-owner';

// The notes page Waldo kept before its memory files: one row per owner. Nothing writes to it any more except a forget. What it
// holds that the files never did is moved into the notes file once, and the row stays as it was. The row keeps who wrote the
// page and whether the run that wrote it had read someone else's words, and the moved lines keep both.
type Sql = SqlStorage;
export type WaldoNotes = Readonly<{ text: string; revision: number; written_by: 'waldo' | 'owner' | 'forget'; written_at: string | null; outside: boolean }>;
type Row = { text: string; revision: number; written_by: WaldoNotes['written_by']; written_at: string | null; outside: number };
const EMPTY: WaldoNotes = { text: '', revision: 0, written_by: 'waldo', written_at: null, outside: false };

const ensure = (sql: Sql) => sql.exec(`CREATE TABLE IF NOT EXISTS waldo_notes (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL,
  revision INTEGER NOT NULL, written_by TEXT NOT NULL, written_at TEXT, outside INTEGER NOT NULL)`);
const exists = (sql: Sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'waldo_notes'").one().n > 0;

export type NotesWrite = Readonly<{ text: string; revision: number; by: WaldoNotes['written_by']; outside: boolean; at: string }>;
export type NotesWritten = Readonly<{ ok: true; notes: WaldoNotes }> | Readonly<{ ok: false; reason: 'stale'; notes: WaldoNotes }>;

export const waldoNotesBook = (sql: Sql) => {
  const read = (): WaldoNotes => {
    if (!exists(sql)) return EMPTY;
    const row = sql.exec<Row>('SELECT text, revision, written_by, written_at, outside FROM waldo_notes WHERE id = 1').toArray()[0];
    return row ? { text: row.text, revision: row.revision, written_by: row.written_by, written_at: row.written_at, outside: row.outside === 1 } : EMPTY;
  };
  const write = (input: NotesWrite): NotesWritten => {
    const current = read();
    if (input.revision !== current.revision) return { ok: false, reason: 'stale', notes: current };
    ensure(sql);
    const notes: WaldoNotes = { text: input.text, revision: current.revision + 1, written_by: input.by, written_at: input.at, outside: input.outside };
    sql.exec(`INSERT INTO waldo_notes (id, text, revision, written_by, written_at, outside) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET text = excluded.text, revision = excluded.revision, written_by = excluded.written_by, written_at = excluded.written_at, outside = excluded.outside`,
    notes.text, notes.revision, notes.written_by, notes.written_at, notes.outside ? 1 : 0);
    return { ok: true, notes };
  };
  return { read, write };
};

// The reasons on the notes-file revisions whose new lines came from the page: the whole page where the file had none, and what
// it was missing where it had.
const SEEDED = 'seeded from Waldo\'s notes page', MOVED = 'copied from the old notes page';

// Moves the page into the notes file, once per page revision, in one transaction with its own marker. A file that has not begun
// starts as the page. One that has gets only the lines no revision of any memory file ever held, so a line Waldo took out stays
// out, under a dated heading that says where they came from; the standing goal is left out, since the file carries its own. A
// line that names what a forget is still clearing is never moved. The marker holds the page's revision, so a build that still
// wrote the page can run again without losing what it wrote.
export const moveOldNotes = (storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>, files: MemoryFiles, heldTopics: () => readonly string[], at: number): void => {
  const { sql } = storage;
  if (!exists(sql)) return;
  storage.transactionSync(() => {
    sql.exec('CREATE TABLE IF NOT EXISTS waldo_notes_moved (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, at INTEGER NOT NULL)');
    const page = waldoNotesBook(sql).read();
    if ((sql.exec<{ revision: number }>('SELECT revision FROM waldo_notes_moved').toArray()[0]?.revision ?? 0) >= page.revision) return;
    const held = holdsIn(heldTopics()), by = page.written_by === 'owner' && !page.outside ? 'owner' as const : 'waldo' as const;
    const lines = linesOf(page.text).filter(text => !held(text)).map((text): MemoryLine => ({ text, by, outside: page.outside }));
    const current = files.read('notes');
    if (current.revision === 0) {
      if (lines.length) files.insert({ name: 'notes', read_revision: 0, lines, written_by: 'waldo', reason: SEEDED, run_id: null, at });
    } else {
      const known = new Set(files.names().flatMap(name => files.revisions(name)).flatMap(file => file.lines.map(line => line.text)));
      const missing = lines.filter(line => !known.has(line.text) && !STANDING_GOAL_LINES.has(line.text));
      const heading = `From the old notes page (last written ${page.written_at ?? 'at an unknown time'}), copied here on ${new Date(at).toISOString().slice(0, 10)}. Keep what still holds and drop the rest:`;
      if (missing.length) files.insert({ name: 'notes', read_revision: current.revision, lines: [...current.lines, { text: heading, by: 'waldo', outside: false }, ...missing], written_by: 'waldo', reason: MOVED, run_id: null, at });
    }
    sql.exec('INSERT INTO waldo_notes_moved (id, revision, at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, at = excluded.at', page.revision, at);
  });
};

// A forget reaches the lines that came from the page wherever the move put them, in every revision of the notes file, as it
// reached them on the page. The rest of the file is not its to clear.
const forgetMovedLines = (sql: Sql, carries: (text: string) => boolean): void => {
  const files = memoryFiles(sql), history = files.revisions('notes');
  const came = new Set(history.flatMap((file, index) => {
    if (file.reason !== SEEDED && file.reason !== MOVED) return [];
    const before = new Set(history[index - 1]?.lines.map(line => line.text));
    return file.lines.map(line => line.text).filter(text => !before.has(text) && carries(text));
  }));
  if (!came.size) return;
  for (const file of history) sql.exec("UPDATE memory_files SET lines = ? WHERE name = 'notes' AND revision = ?", JSON.stringify(file.lines.filter(line => !came.has(line.text))), file.revision);
  const current = files.read('notes');
  files.insert({ name: 'notes', read_revision: current.revision, lines: current.lines, written_by: 'forget', reason: 'a forget removed lines', run_id: null, at: Date.now() });
};

// A forget clears the whole page when it carries what is forgotten: the page is one piece of Waldo's prose, so cutting a phrase
// out of it could leave a sentence that still says it.
export const forgetWaldoNotes = (sql: Sql, texts: readonly string[], at: string): number => {
  const topics = [...new Set(texts.map(text => text.trim()).filter(Boolean))];
  if (!topics.length || !exists(sql)) return 0;
  const carries = holdsIn(topics), book = waldoNotesBook(sql), current = book.read();
  forgetMovedLines(sql, carries);
  if (carries(current.text)) book.write({ text: '', revision: current.revision, by: 'forget', outside: false, at });
  // Nothing is left to clean: the purge counts what remains, and both are now clean.
  return 0;
};
