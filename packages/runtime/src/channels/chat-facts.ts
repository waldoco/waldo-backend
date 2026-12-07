import { inboxDedupeKey, literalTextRedactor, type ConversationEntry, type InboxFactInput } from '@waldo/contracts';
import { OWNER_ANSWERED_OUTSIDE, OWNER_SAID, WALDO_READ_OUTSIDE, type EpisodeIndex } from './episodes';

// What the owner and Waldo said reaches the next run as a fact like any other (contracts inbox/facts.ts, 'chat'): each reply
// Waldo writes to an owner's message, with every word the owner wrote since Waldo last spoke, whole, as the episode index
// holds them. A tool's output never enters the index, so it never enters the fact. A reply to anything but the owner (a run's
// own prompt) is no exchange and writes none.
type Row = Readonly<{ ref: number; entry_id: string; speaker: string; text: string }>;
const OWNER_ROWS: ReadonlySet<string> = new Set(['owner', OWNER_SAID, OWNER_ANSWERED_OUTSIDE, 'quoted']);
const OUTSIDE_ROWS: ReadonlySet<string> = new Set(['quoted', OWNER_ANSWERED_OUTSIDE, WALDO_READ_OUTSIDE]);
const REFS_MAX = 200;
// Kept well under the store's row size, so a fact never fails the save of the reply it comes from.
const WORDS_MAX_BYTES = 1_000_000;

// One message's rows are slices of its text in order, so they join back whole; messages are kept apart.
const words = (rows: readonly Row[]): string => {
  const messages: string[][] = [];
  rows.forEach((row, at) => { if (at === 0 || rows[at - 1]!.entry_id !== row.entry_id) messages.push([]); messages.at(-1)!.push(row.text); });
  return messages.map(parts => parts.join('')).join('\n\n');
};

export const withChatFacts = (index: EpisodeIndex, sql: SqlStorage, append: (fact: InboxFactInput) => void): EpisodeIndex => ({
  ...index,
  replied(entry: ConversationEntry, at: number) {
    const rows = (where: string, ...args: (string | number)[]) => sql.exec<Row>(`SELECT rowid AS ref, entry_id, speaker, text FROM episodes WHERE ${where} ORDER BY rowid`, ...args).toArray();
    const reply = rows('entry_id = ?', entry.id);
    if (!reply.length || entry.parentId === null || !rows('entry_id = ?', entry.parentId).some(row => OWNER_ROWS.has(row.speaker))) return;
    const before = sql.exec<{ last: number | null }>('SELECT MAX(rowid) AS last FROM episodes WHERE rowid < ? AND speaker IN (?, ?)', reply[0]!.ref, 'waldo', WALDO_READ_OUTSIDE).one().last ?? 0;
    const owner = rows('rowid > ? AND rowid < ?', before, reply[0]!.ref).filter(row => OWNER_ROWS.has(row.speaker));
    // A second reply to words Waldo already answered (a run's own message after the turn) is no new exchange.
    if (!owner.length) return;
    const outside = [...owner, ...reply].some(row => OUTSIDE_ROWS.has(row.speaker));
    const said = { owner: words(owner), waldo: words(reply) };
    const paged = new TextEncoder().encode(JSON.stringify(said)).length > WORDS_MAX_BYTES;
    append({ dedupe_key: inboxDedupeKey.chat(entry.id), occurred_at: at, body: { kind: 'chat', surface: entry.surface, ...(paged ? { owner: '', waldo: '', paged: true as const } : said),
      // Pointers, not words: the newest rows when a long burst has more than the fact can name.
      refs: [...owner, ...reply].map(row => String(row.ref)).slice(-REFS_MAX), ...(outside ? { read_outside: true as const } : {}) } });
  },
});

// Forget reaches the words a chat fact holds, as it does the transcript they came from. Answers how many still hold a text.
export const forgetChatFacts = (sql: Pick<SqlStorage, 'exec'>, texts: readonly string[], marker: string): number => {
  const redact = literalTextRedactor(texts, marker);
  let left = 0;
  for (const row of sql.exec<{ seq: number; body: string }>("SELECT seq, body FROM inbox_facts WHERE kind = 'chat'").toArray()) {
    const body = JSON.parse(row.body) as { owner: string; waldo: string };
    const owner = redact(body.owner), waldo = redact(body.waldo);
    if (owner !== body.owner || waldo !== body.waldo) sql.exec('UPDATE inbox_facts SET body = ? WHERE seq = ?', JSON.stringify({ ...body, owner, waldo }), row.seq);
    if (redact(owner) !== owner || redact(waldo) !== waldo) left += 1;
  }
  return left;
};
