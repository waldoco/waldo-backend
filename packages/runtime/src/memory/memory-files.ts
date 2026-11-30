import { BUDGET_CHARS_PER_TOKEN, MEMORY_FILE_NAMES, type MemoryFileName, type ModelContextSpec } from '@waldo/contracts';
import { holdsIn } from './forget-guard';

// Waldo's memory files (ADR-0091): four core files (what it knows about the owner, their health in words, the people around
// them, its own working notes) and topic files it creates on its judgment (people/<name>.md, projects/<name>.md,
// health/<thread>.md, ...), each with a one-line summary for the index. One owner-object table keeps every revision; nothing is
// updated in place except by a forget or a rename, which moves a file's whole history to its new path. Each
// line carries its author, so a line the owner wrote is never overwritten by Waldo, only suggested beside, and whether a run
// that had read someone else's words wrote it, so a later run reads that line as data from outside, never as Waldo's own read.
export { MEMORY_FILE_NAMES, type MemoryFileName };
export type MemoryLine = Readonly<{ text: string; by: 'waldo' | 'owner'; outside: boolean }>;
export type MemoryFile = Readonly<{
  name: string; revision: number; lines: readonly MemoryLine[];
  // A topic file's one-line summary for the index; null on the core files. A retired topic file keeps its history.
  summary: string | null; retired: boolean;
  written_by: 'waldo' | 'owner' | 'forget'; reason: string; run_id: string | null; at: number | null;
}>;

type Sql = SqlStorage;
type Row = { name: string; revision: number; lines: string; summary: string | null; retired: number; written_by: MemoryFile['written_by']; reason: string; run_id: string | null; at: number };
export const isCoreFile = (name: string): name is MemoryFileName => (MEMORY_FILE_NAMES as readonly string[]).includes(name);

const exists = (sql: Sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_files'").one().n > 0;
const ensure = (sql: Sql) => sql.exec(`CREATE TABLE IF NOT EXISTS memory_files (
  name TEXT NOT NULL, revision INTEGER NOT NULL, lines TEXT NOT NULL, summary TEXT, retired INTEGER NOT NULL DEFAULT 0,
  written_by TEXT NOT NULL CHECK (written_by IN ('waldo','owner','forget')), reason TEXT NOT NULL, run_id TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (name, revision))`);
const fileOf = (row: Row): MemoryFile => ({ ...row, lines: JSON.parse(row.lines) as MemoryLine[], retired: row.retired === 1 });
const empty = (name: string): MemoryFile => ({ name, revision: 0, lines: [], summary: null, retired: false, written_by: 'waldo', reason: '', run_id: null, at: null });

export const linesOf = (content: string): string[] => content.split('\n').map(line => line.trimEnd()).filter(line => line.trim() !== '');
export const tokensOf = (lines: readonly MemoryLine[] | readonly string[]): number =>
  Math.ceil(lines.reduce((chars, line) => chars + (typeof line === 'string' ? line : line.text).length + 1, 0) / BUDGET_CHARS_PER_TOKEN);

// The core files share 2% of the window the active model can actually use, split by how much each file tends to carry. A
// topic file is read when needed, not on every run, and gets half a percent of its own.
const SHARE_OF_USABLE = 0.02;
const TOPIC_SHARE_OF_USABLE = 0.005;
const WEIGHTS: Readonly<Record<MemoryFileName, number>> = { profile: 0.3, notes: 0.25, constellation: 0.25, health: 0.2 };
export type MemoryFileBudgets = Readonly<Record<MemoryFileName | 'topic', number>>;
export const memoryFileBudgets = (spec: ModelContextSpec): MemoryFileBudgets => {
  const usable = spec.context_window_tokens - spec.output_reserve_tokens - spec.safety_margin_tokens, total = Math.floor(usable * SHARE_OF_USABLE);
  return { ...Object.fromEntries(MEMORY_FILE_NAMES.map(name => [name, Math.floor(total * WEIGHTS[name])])) as Record<MemoryFileName, number>, topic: Math.floor(usable * TOPIC_SHARE_OF_USABLE) };
};
export const MEMORY_INDEX_PAGE = 50;
export const budgetOf = (budgets: MemoryFileBudgets, name: string): number => (isCoreFile(name) ? budgets[name] : budgets.topic);

export type Written = Readonly<{ ok: true; file: MemoryFile }>;
export type StaleRevision = Readonly<{ ok: false; code: 'stale_revision'; current: number }>;

export const memoryFiles = (sql: Sql) => {
  const read = (name: string, revision?: number): MemoryFile => {
    if (!exists(sql)) return empty(name);
    const row = revision === undefined
      ? sql.exec<Row>('SELECT * FROM memory_files WHERE name = ? ORDER BY revision DESC LIMIT 1', name).toArray()[0]
      : sql.exec<Row>('SELECT * FROM memory_files WHERE name = ? AND revision = ?', name, revision).toArray()[0];
    return row ? fileOf(row) : empty(name);
  };
  // A write names the revision it read; one written since is never overwritten unseen.
  // A summary or retirement left out carries over from the revision read.
  type Next = Omit<MemoryFile, 'revision' | 'at' | 'summary' | 'retired'> & Readonly<{ read_revision: number; at: number; summary?: string | null; retired?: boolean }>;
  const insert = (next: Next): Written | StaleRevision => {
    const current = read(next.name);
    if (next.read_revision !== current.revision) return { ok: false, code: 'stale_revision', current: current.revision };
    ensure(sql);
    sql.exec('INSERT INTO memory_files (name, revision, lines, summary, retired, written_by, reason, run_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      next.name, current.revision + 1, JSON.stringify(next.lines), next.summary === undefined ? current.summary : next.summary,
      (next.retired ?? current.retired) ? 1 : 0, next.written_by, next.reason, next.run_id, next.at);
    return { ok: true, file: read(next.name) };
  };
  const revisions = (name: string): MemoryFile[] =>
    exists(sql) ? sql.exec<Row>('SELECT * FROM memory_files WHERE name = ? ORDER BY revision', name).toArray().map(fileOf) : [];
  const names = (): string[] => (exists(sql) ? sql.exec<{ name: string }>('SELECT DISTINCT name FROM memory_files ORDER BY name').toArray().map(row => row.name) : []);
  // The topic files in use, newest revision of each, by path; a retired one is left out.
  const topics = (): MemoryFile[] => names().filter(name => !isCoreFile(name)).map(name => read(name)).filter(file => !file.retired);
  // A rename moves the whole history to the new path, then records itself as the next revision there.
  const rename = (input: Readonly<{ from: string; to: string; read_revision: number; reason: string; run_id: string | null; at: number }>): Written | StaleRevision | Readonly<{ ok: false; code: 'exists' | 'missing' }> => {
    const current = read(input.from);
    if (current.revision === 0 || current.retired) return { ok: false, code: 'missing' };
    if (input.read_revision !== current.revision) return { ok: false, code: 'stale_revision', current: current.revision };
    if (read(input.to).revision !== 0) return { ok: false, code: 'exists' };
    sql.exec('UPDATE memory_files SET name = ? WHERE name = ?', input.to, input.from);
    return insert({ name: input.to, read_revision: current.revision, lines: current.lines, written_by: 'waldo', reason: `renamed from ${input.from}: ${input.reason}`, run_id: input.run_id, at: input.at });
  };
  // The topic files a page at a time, for the index the run sees and the one the tool views: never cut, the rest a page on.
  const topicPage = (page: number): Readonly<{ files: MemoryFile[]; total: number; more: boolean }> => {
    const all = topics();
    return { files: all.slice((page - 1) * MEMORY_INDEX_PAGE, page * MEMORY_INDEX_PAGE), total: all.length, more: all.length > page * MEMORY_INDEX_PAGE };
  };
  return { read, insert, revisions, names, topics, topicPage, rename };
};
export type MemoryFiles = ReturnType<typeof memoryFiles>;

export type WaldoWrite = Readonly<{
  name: string; read_revision: number; content: string; reason: string; run_id: string | null; at: number;
  budgetTokens: number;
  // A topic file's summary for the index; create needs one, a write may change it.
  summary?: string;
  // create: a new topic file, at its current revision (0, or a retired file's last, which this brings back).
  create?: boolean;
  // The run had read someone else's words (mail, a page, a connected tool): every line it adds or changes is marked outside.
  outside: boolean;
  // Lines the caller has grounded in the owner's own words in their own turn; only those may be marked as the owner's.
  ownerLines?: readonly string[];
}>;
export type WaldoWritten = Written | StaleRevision
  | Readonly<{ ok: false; code: 'owner_line_changed' | 'owner_line_missing'; lines: readonly string[] }>
  | Readonly<{ ok: false; code: 'over_budget'; budget_tokens: number; tokens: number }>
  | Readonly<{ ok: false; code: 'exists' | 'missing' | 'retired' }>;

// Waldo rewrites a whole file. Every owner line of the revision it read must stand in the new text verbatim; Waldo may add a
// suggestion beside one but never changes it, except in the owner's own turn, where a line they give (ownerLines) may replace
// one of theirs: their correction wins. A line kept as it was keeps its outside mark; a line added or changed takes the run's.
// A line granted to the owner is theirs and never outside: the caller grants one only in the owner's own untainted turn.
// A write past the budget is refused unless it does not grow the file, so owner lines alone past it never block Waldo. A file past its budget is refused so Waldo condenses it; nothing is cut.
export const writeAsWaldo = (files: MemoryFiles, input: WaldoWrite): WaldoWritten => {
  const current = files.read(input.name);
  if (input.create && current.revision !== 0 && !current.retired) return { ok: false, code: 'exists' };
  if (!input.create && !isCoreFile(input.name) && current.revision === 0) return { ok: false, code: 'missing' };
  if (!input.create && current.retired) return { ok: false, code: 'retired' };
  if (!input.create && input.read_revision !== current.revision) return { ok: false, code: 'stale_revision', current: current.revision };
  const lines = linesOf(input.content);
  const granted = (input.ownerLines ?? []).map(line => line.trim()).filter(Boolean);
  const missing = granted.filter(line => !lines.includes(line));
  if (missing.length) return { ok: false, code: 'owner_line_missing', lines: missing };
  const kept = current.lines.filter(line => line.by === 'owner').map(line => line.text);
  const dropped = granted.length ? [] : kept.filter(line => !lines.includes(line));
  if (dropped.length) return { ok: false, code: 'owner_line_changed', lines: dropped };
  const tokens = tokensOf(lines);
  if (tokens > input.budgetTokens && tokens > tokensOf(current.lines)) return { ok: false, code: 'over_budget', budget_tokens: input.budgetTokens, tokens };
  const owners = new Set([...kept.filter(line => lines.includes(line)), ...granted]);
  const before = new Map(current.lines.map(line => [line.text, line.outside] as const));
  return files.insert({
    name: input.name, read_revision: input.create ? current.revision : input.read_revision,
    lines: lines.map(text => owners.has(text) ? { text, by: 'owner', outside: false } : { text, by: 'waldo', outside: before.get(text) ?? input.outside }),
    written_by: 'waldo', reason: input.reason, run_id: input.run_id, at: input.at,
    ...(input.summary === undefined || isCoreFile(input.name) ? {} : { summary: input.summary }), ...(input.create ? { retired: false } : {}),
  });
};

// The owner's own edit from the app: a line they left as it was keeps its author and mark, and a line they wrote or changed is
// theirs and never outside.
// Their edit is never refused for size; the run shows the file whole and asks Waldo to condense its own lines.
export const ownerEdit = (files: MemoryFiles, input: Readonly<{ name: string; read_revision: number; content: string; at: number }>): Written | StaleRevision => {
  const before = new Map(files.read(input.name).lines.map(line => [line.text, line] as const));
  return files.insert({
    name: input.name, read_revision: input.read_revision,
    lines: linesOf(input.content).map(text => before.get(text) ?? { text, by: 'owner', outside: false }),
    written_by: 'owner', reason: 'the owner edited this file', run_id: null, at: input.at,
  });
};

// A forget reaches the history too: every line that carries a topic leaves every revision, the owner's lines included, and a
// reason or summary that carries one is replaced. One 'forget' revision records that it happened without naming the topic. A
// topic file whose path names what is forgotten (people/ann-varga.md for "Ann Varga") goes whole, every revision. Returns
// what is still held, which is always none once the rewrite lands.
const FORGET_REASON = 'a forget removed lines';
export const forgetMemoryFiles = (sql: Sql, texts: readonly string[], at: number): number => {
  const topics = [...new Set(texts.map(text => text.trim()).filter(Boolean))];
  if (!topics.length || !exists(sql)) return 0;
  const carries = holdsIn(topics);
  const files = memoryFiles(sql);
  for (const name of files.names()) {
    if (!isCoreFile(name) && carries(name.replace(/\.md$/, '').replace(/[/_-]/g, ' '))) { sql.exec('DELETE FROM memory_files WHERE name = ?', name); continue; }
    let touched = false;
    for (const file of files.revisions(name)) {
      const lines = file.lines.filter(line => !carries(line.text));
      const reason = carries(file.reason) ? FORGET_REASON : file.reason;
      const summary = file.summary !== null && carries(file.summary) ? '' : file.summary;
      if (lines.length === file.lines.length && reason === file.reason && summary === file.summary) continue;
      touched = true;
      sql.exec('UPDATE memory_files SET lines = ?, reason = ?, summary = ? WHERE name = ? AND revision = ?', JSON.stringify(lines), reason, summary, name, file.revision);
    }
    if (!touched) continue;
    const current = files.read(name);
    files.insert({ name, read_revision: current.revision, lines: current.lines, written_by: 'forget', reason: FORGET_REASON, run_id: null, at });
  }
  return 0;
};
