import { inboxFactBodySchema, inboxFactInputSchema, type InboxFact, type InboxFactBody, type InboxFactInput } from '@waldo/contracts';
import { ftsQuery } from '../channels/episodes';

// The owner's inbox of facts, in the owner's Durable Object (the only writer). Nothing is dropped: a run reads every fact
// since its cursor, a page at a time, and the next pointer says where the following page starts. Duplicates by dedupe key
// are refused at the table, so a queue or webhook redelivery is harmless.
export type AppendResult = Readonly<{ state: 'inserted'; seq: number }> | Readonly<{ state: 'duplicate'; seq: number }>;
export type InboxPage = Readonly<{ facts: readonly (InboxFact | UnreadableFact)[]; next: number | null; remaining: number }>;
// ref is 'fact:<seq>' (read with get) or 'note:<id>'.
export type InboxSearchHit = Readonly<{ ref: string; kind: InboxFactBody['kind'] | 'note'; occurred_at: number; snippet: string }>;

// A stored row a later, stricter schema no longer reads is shown as unreadable (never dropped, never fatal to the page).
export type UnreadableFact = Readonly<{ seq: number; dedupe_key: string; occurred_at: number; received_at: number; age_ms: number; trace_id: string | null; body: null; unreadable: true }>;
export type InboxPort = Readonly<{
  append(input: InboxFactInput): AppendResult;
  // Facts with seq > cursor, oldest first, at most pageSize; next is the cursor for the following page, null at the end.
  listSince(cursor: number, pageSize: number): InboxPage;
  get(seq: number): InboxFact | UnreadableFact | null;
  latest(): number;
  // The newest fact whose dedupe key starts with prefix (one event's or one message's earlier versions).
  lastWithPrefix(prefix: string): InboxFact | UnreadableFact | null;
  // The fact stored under exactly this dedupe key.
  withKey(dedupeKey: string): InboxFact | UnreadableFact | null;
  // Whether any fact of this kind carries this trace: a backfill's facts share the trace of its onboarding page facts.
  tracedBy(kind: InboxFactBody['kind'], traceId: string): boolean;
  // Full-text search over mail facts (sender, subject, first lines); notes are indexed with indexNote.
  search(query: string, limit: number): readonly InboxSearchHit[];
  indexNote(noteId: string, text: string, at: number): void;
  removeNote(noteId: string): void;
  // Erasure: every fact and index row.
  erase(): void;
}>;

export const INBOX_MAX_PAGE = 200;

export const applyInboxSchema = (sql: SqlStorage): void => {
  sql.exec(`CREATE TABLE IF NOT EXISTS inbox_facts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    trace_id TEXT,
    body TEXT NOT NULL
  )`);
  sql.exec('CREATE INDEX IF NOT EXISTS inbox_facts_kind ON inbox_facts (kind, seq)');
  sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS inbox_search USING fts5(ref UNINDEXED, kind UNINDEXED, at UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2')");
};

type Row = { seq: number; dedupe_key: string; occurred_at: number; received_at: number; trace_id: string | null; body: string };

const searchText = (body: InboxFactBody): string | null =>
  body.kind === 'mail' ? [body.from, body.subject, body.first_lines, body.account].join('\n') : null;

// arrived is told after each new (not duplicate) fact: OwnerDO passes lane B's loopFactsArrived, whose merge window turns a
// burst into one wake. Duplicates never wake anything.
export const inboxStore = (sql: SqlStorage, now: () => number = Date.now, arrived?: (seq: number, body: InboxFactBody) => void): InboxPort => {
  applyInboxSchema(sql);
  const factOf = (row: Row): InboxFact | UnreadableFact => {
    const head = { seq: row.seq, dedupe_key: row.dedupe_key, occurred_at: row.occurred_at, received_at: row.received_at, age_ms: Math.max(0, now() - row.occurred_at), trace_id: row.trace_id };
    let parsed: unknown;
    try { parsed = JSON.parse(row.body); } catch { return { ...head, body: null, unreadable: true }; }
    const body = inboxFactBodySchema.safeParse(parsed);
    return body.success ? { ...head, body: body.data } : { ...head, body: null, unreadable: true };
  };
  const COLUMNS = 'seq, dedupe_key, occurred_at, received_at, trace_id, body';
  return {
    append(raw) {
      const input = inboxFactInputSchema.parse(raw);
      const held = sql.exec<{ seq: number }>('SELECT seq FROM inbox_facts WHERE dedupe_key = ?', input.dedupe_key).toArray()[0];
      if (held) return { state: 'duplicate', seq: held.seq };
      const seq = sql.exec<{ seq: number }>(
        `INSERT INTO inbox_facts (dedupe_key, kind, occurred_at, received_at, trace_id, body) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq`,
        input.dedupe_key, input.body.kind, input.occurred_at, now(), input.trace_id ?? null, JSON.stringify(input.body),
      ).one().seq;
      const indexed = searchText(input.body);
      if (indexed) sql.exec('INSERT INTO inbox_search (ref, kind, at, text) VALUES (?, ?, ?, ?)', `fact:${seq}`, input.body.kind, input.occurred_at, indexed);
      arrived?.(seq, input.body);
      return { state: 'inserted', seq };
    },
    listSince(cursor, pageSize) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > INBOX_MAX_PAGE) throw new RangeError('invalid inbox page request');
      const rows = sql.exec<Row>(`SELECT ${COLUMNS} FROM inbox_facts WHERE seq > ? ORDER BY seq LIMIT ?`, cursor, pageSize + 1).toArray();
      const facts = rows.slice(0, pageSize).map(factOf);
      const last = facts.at(-1)?.seq ?? cursor;
      const remaining = sql.exec<{ n: number }>('SELECT count(*) AS n FROM inbox_facts WHERE seq > ?', last).one().n;
      return { facts, next: rows.length > pageSize ? last : null, remaining };
    },
    get(seq) {
      const row = sql.exec<Row>(`SELECT ${COLUMNS} FROM inbox_facts WHERE seq = ?`, seq).toArray()[0];
      return row ? factOf(row) : null;
    },
    latest: () => sql.exec<{ n: number | null }>('SELECT max(seq) AS n FROM inbox_facts').one().n ?? 0,
    lastWithPrefix(prefix) {
      if (!prefix) throw new RangeError('empty dedupe prefix');
      // A range on the unique key's index: every key that starts with prefix sorts between it and prefix + the last code point.
      const row = sql.exec<Row>(`SELECT ${COLUMNS} FROM inbox_facts WHERE dedupe_key >= ? AND dedupe_key < ? ORDER BY seq DESC LIMIT 1`, prefix, `${prefix}\u{10ffff}`).toArray()[0];
      return row ? factOf(row) : null;
    },
    withKey(dedupeKey) {
      const row = sql.exec<Row>(`SELECT ${COLUMNS} FROM inbox_facts WHERE dedupe_key = ?`, dedupeKey).toArray()[0];
      return row ? factOf(row) : null;
    },
    tracedBy: (kind, traceId) => sql.exec('SELECT 1 FROM inbox_facts WHERE kind = ? AND trace_id = ? LIMIT 1', kind, traceId).toArray().length > 0,
    search(query, limit) {
      const match = ftsQuery(query);
      if (match === null) return [];
      return sql.exec<{ ref: string; kind: string; at: number; snippet: string }>(
        `SELECT ref, kind, at, snippet(inbox_search, 3, '[', ']', '...', 16) AS snippet FROM inbox_search WHERE inbox_search MATCH ? ORDER BY bm25(inbox_search) LIMIT ?`,
        match, Math.min(Math.max(1, limit), 50),
      ).toArray().map(row => ({ ref: row.ref, kind: row.kind as InboxSearchHit['kind'], occurred_at: row.at, snippet: row.snippet }));
    },
    indexNote(noteId, text, at) {
      sql.exec('DELETE FROM inbox_search WHERE ref = ?', `note:${noteId}`);
      if (text.trim()) sql.exec('INSERT INTO inbox_search (ref, kind, at, text) VALUES (?, ?, ?, ?)', `note:${noteId}`, 'note', at, text);
    },
    removeNote(noteId) { sql.exec('DELETE FROM inbox_search WHERE ref = ?', `note:${noteId}`); },
    erase() { sql.exec('DELETE FROM inbox_facts'); sql.exec('DELETE FROM inbox_search'); },
  };
};
