// The card and index as a conversation's history began, held so the top of every request stays the same bytes while the
// history after it is reused from the provider's cache. A snapshot is kept per history (its epoch: the model and the
// history's first message), so a chat and a run that read the same history share one, and one that reads a shorter window
// keeps its own. It is retaken only when the history is rewritten anyway: its first message changed (a stepped cut or a
// compaction) or the longest cache lifetime has passed since it was last used. Until then a change to the card or index is
// shown at the end of the newest message, line by line, as it stands now. A forget drops the snapshot (forgetMemoryFiles),
// so the next request shows the files as they are.
export const TOP_HOLDS_MS = 60 * 60 * 1000;

const ensure = (sql: SqlStorage) => sql.exec(`CREATE TABLE IF NOT EXISTS memory_top (
  epoch TEXT PRIMARY KEY, card TEXT NOT NULL, index_text TEXT NOT NULL, used_at INTEGER NOT NULL)`);
const exists = (sql: SqlStorage) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'memory_top'").one().n > 0;

// FNV-1a over the model and the history's first message: a short key, not a secret.
export const historyEpoch = (model: string, history: readonly Readonly<{ role: string; content: string }>[]): string => {
  let hash = 0x811c9dc5;
  for (const char of `${model}\n${history[0]?.role ?? ''}\n${history[0]?.content ?? ''}`) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return `${model}:${history.length ? hash.toString(16) : 'empty'}`;
};

export const dropMemoryTop = (sql: SqlStorage): void => { if (exists(sql)) sql.exec('DELETE FROM memory_top'); };

// What changed between two texts, a line at a time: lines now there that were not, then lines gone.
const changes = (label: string, then: string, now: string): string[] => {
  if (then === now) return [];
  const before = new Set(then.split('\n')), after = new Set(now.split('\n'));
  return [`${label}:`, ...[...after].filter(line => !before.has(line)).map(line => `+ ${line}`), ...[...before].filter(line => !after.has(line)).map(line => `- ${line}`)];
};

export type MemoryTopShown = Readonly<{ card: string; index: string; changed: string }>;
export const memoryTop = (sql: SqlStorage) => (current: Readonly<{ card: string; index: string }>, epoch: string, now: number): MemoryTopShown => {
  ensure(sql);
  sql.exec('DELETE FROM memory_top WHERE used_at < ?', now - TOP_HOLDS_MS);
  const held = sql.exec<{ card: string; index_text: string }>('SELECT card, index_text FROM memory_top WHERE epoch = ?', epoch).toArray()[0];
  if (!held) {
    sql.exec('INSERT INTO memory_top (epoch, card, index_text, used_at) VALUES (?, ?, ?, ?)', epoch, current.card, current.index, now);
    return { ...current, changed: '' };
  }
  sql.exec('UPDATE memory_top SET used_at = ? WHERE epoch = ?', now, epoch);
  const lines = [...changes('card', held.card, current.card), ...changes('index', held.index_text, current.index)];
  return { card: held.card, index: held.index_text, changed: lines.length ? ['Your card or index changed since this conversation began; this is how they stand now:', ...lines].join('\n') : '' };
};
