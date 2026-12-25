import { localIso } from '../channels/reminders';
import { holdsIn } from '../memory/forget-guard';
import { TOOL_PERMISSIONS, toldTodayArgsSchema, triggerTypeSchema, type ToldTodayArgs, type ToolHandler } from '@waldo/contracts';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import type { OwnerClock } from '../tools/live/get-context';
import type { ConversationEntry } from '@waldo/contracts';
import type { CompactionSettings } from '../conversation/compaction';
import { surelyShown } from '../conversation/run-timeline';

type ChainRead = Readonly<{ entries: readonly ConversationEntry[]; leafId: string | null }>;

// The told-today record: everything Waldo said or did on any surface, and what the owner said back, in words. The outbox writes
// a row when a send is actually delivered, the brain writes one for each action it took or chose not to take, and ingress writes
// the owner's replies, reactions, edits and undos against the message they are about. Every run reads today's rows; the weekly
// review reads a week of feedback. One writer: the owner object (OwnerDO), which owns this SQLite.
//
// Privacy: rows hold Waldo's and the owner's words, as the chat history already does, so readings the owner was told may be in
// them. Rows live 8 days (a week of feedback for the weekly review, plus a day), a forget deletes any row carrying the forgotten
// text, and nothing here is logged.
type Sql = Pick<SqlStorage, 'exec'>;

export const TOLD_SURFACES = ['app', 'whatsapp', 'imessage', 'email', 'push', 'telegram'] as const;
export type ToldSurface = (typeof TOLD_SURFACES)[number];
// Whether a message on this surface raises a notification by itself. The app's does not: a push is sent beside it.
export const NOTIFIES_ITSELF: Readonly<Record<ToldSurface, boolean>> = { app: false, whatsapp: true, imessage: true, email: true, push: true, telegram: true };
// said: a message Waldo delivered. did: an action Waldo took. declined: something Waldo chose not to do, with its reason.
// reply, reaction, edit, undo: the owner's, about one of Waldo's rows where it can be told which.
export const TOLD_KINDS = ['said', 'did', 'declined', 'reply', 'reaction', 'edit', 'undo'] as const;
export type ToldKind = (typeof TOLD_KINDS)[number];
const WALDO_KINDS: ReadonlySet<ToldKind> = new Set(['said', 'did', 'declined']);

export type ToldRow = Readonly<{
  seq: number; id: string; at: number; surface: ToldSurface | null; actor: 'waldo' | 'owner'; kind: ToldKind; text: string;
  refersTo: string | null; providerIds: readonly string[]; reason: string | null; undoRef: string | null; undoUntil: number | null; runId: string | null;
}>;

export const TOLD_KEPT_MS = 8 * 24 * 60 * 60_000;
// After this long with no owner row after it, a message Waldo sent first counts as ignored for the weekly review.
export const IGNORED_AFTER_MS = 12 * 60 * 60_000;

const DDL = [
  `CREATE TABLE IF NOT EXISTS told_today (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    id           TEXT NOT NULL UNIQUE,
    at           INTEGER NOT NULL,
    surface      TEXT CHECK (surface IS NULL OR surface IN ('app', 'whatsapp', 'imessage', 'email', 'push', 'telegram')),
    actor        TEXT NOT NULL CHECK (actor IN ('waldo', 'owner')),
    kind         TEXT NOT NULL CHECK (kind IN ('said', 'did', 'declined', 'reply', 'reaction', 'edit', 'undo')),
    text         TEXT NOT NULL,
    refers_to    TEXT,
    provider_ids TEXT NOT NULL DEFAULT '[]',
    reason       TEXT,
    undo_ref     TEXT,
    undo_until   INTEGER,
    run_id       TEXT,
    CHECK ((actor = 'waldo') = (kind IN ('said', 'did', 'declined'))),
    CHECK (kind <> 'declined' OR reason IS NOT NULL)
  );`,
  'CREATE INDEX IF NOT EXISTS told_today_at ON told_today (at);',
  'CREATE INDEX IF NOT EXISTS told_today_refers ON told_today (refers_to) WHERE refers_to IS NOT NULL;',
] as const;

export const ensureToldToday = (sql: Sql): void => { for (const statement of DDL) sql.exec(statement); };

type Raw = { seq: number; id: string; at: number; surface: ToldSurface | null; actor: 'waldo' | 'owner'; kind: ToldKind; text: string; refers_to: string | null;
  provider_ids: string; reason: string | null; undo_ref: string | null; undo_until: number | null; run_id: string | null };
const row = (raw: Raw): ToldRow => ({ seq: raw.seq, id: raw.id, at: raw.at, surface: raw.surface, actor: raw.actor, kind: raw.kind, text: raw.text, refersTo: raw.refers_to,
  providerIds: JSON.parse(raw.provider_ids) as string[], reason: raw.reason, undoRef: raw.undo_ref, undoUntil: raw.undo_until, runId: raw.run_id });

export type WaldoEntry = Readonly<{ id: string; at: number; surface: ToldSurface | null; kind: 'said' | 'did' | 'declined'; text: string;
  providerIds?: readonly string[]; reason?: string; undoRef?: string; undoUntil?: number; runId?: string }>;
// refersTo names the row the owner's entry is about: its told id, or the provider message id the surface reported (a WhatsApp
// reaction names the wamid it reacts to). An id that matches no row keeps the entry, unattached.
export type OwnerEntry = Readonly<{ id: string; at: number; surface: ToldSurface; kind: 'reply' | 'reaction' | 'edit' | 'undo'; text: string;
  refersTo?: Readonly<{ toldId: string }> | Readonly<{ providerId: string }> }>;

// The store the owner object holds; the outbox and the brain write it, ingress uses recordOwner. loopToldToday (below) adapts it
// to the loop's ToldTodayStore.
export type ToldTodayStore = Readonly<{
  recordWaldo(entry: WaldoEntry): boolean;
  recordOwner(entry: OwnerEntry): boolean;
  readDay(now: number, timezone: string): readonly ToldRow[];
  since(at: number): readonly ToldRow[];
  byProviderId(providerId: string): ToldRow | undefined;
  forget(texts: readonly string[]): number;
  prune(now: number): number;
}>;

export const toldToday = (sql: Sql): ToldTodayStore => {
  ensureToldToday(sql);
  const insert = (entry: Omit<ToldRow, 'providerIds' | 'seq'> & { providerIds: readonly string[] }): boolean => {
    if (!Number.isSafeInteger(entry.at) || entry.at <= 0) throw new Error('told-today entry needs a time');
    if (!entry.id) throw new Error('told-today entry needs an id');
    // Keyed by the caller's id, so a settlement replayed after a restart writes once. Checked first: workerd counts a conflicting
    // DO NOTHING insert as a written row.
    if (sql.exec('SELECT 1 FROM told_today WHERE id = ?', entry.id).toArray().length) return false;
    sql.exec(`INSERT INTO told_today (id, at, surface, actor, kind, text, refers_to, provider_ids, reason, undo_ref, undo_until, run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    entry.id, entry.at, entry.surface, entry.actor, entry.kind, entry.text, entry.refersTo, JSON.stringify(entry.providerIds.filter(Boolean)),
    entry.reason, entry.undoRef, entry.undoUntil, entry.runId);
    return true;
  };
  const byProviderId = (providerId: string): ToldRow | undefined => sql.exec<Raw>(
    "SELECT told_today.* FROM told_today, json_each(told_today.provider_ids) AS p WHERE p.value = ? AND actor = 'waldo' ORDER BY seq DESC LIMIT 1", providerId).toArray().map(row)[0];
  const select = (where: string, ...args: unknown[]) => sql.exec<Raw>(`SELECT * FROM told_today WHERE ${where} ORDER BY at, seq`, ...args).toArray().map(row);
  return {
    recordWaldo: (entry) => {
      if (!WALDO_KINDS.has(entry.kind)) throw new Error('not a Waldo kind');
      return insert({ id: entry.id, at: entry.at, surface: entry.surface, actor: 'waldo', kind: entry.kind, text: entry.text, refersTo: null,
        providerIds: entry.providerIds ?? [], reason: entry.reason ?? null, undoRef: entry.undoRef ?? null, undoUntil: entry.undoUntil ?? null, runId: entry.runId ?? null });
    },
    recordOwner: (entry) => {
      const target = entry.refersTo === undefined ? null
        : 'toldId' in entry.refersTo ? entry.refersTo.toldId : byProviderId(entry.refersTo.providerId)?.id ?? null;
      return insert({ id: entry.id, at: entry.at, surface: entry.surface, actor: 'owner', kind: entry.kind, text: entry.text, refersTo: target,
        providerIds: [], reason: null, undoRef: null, undoUntil: null, runId: null });
    },
    readDay: (now, timezone) => {
      const day = localIso(now, timezone).slice(0, 10);
      // Two days back covers every zone's local day; the day test is done on the owner's clock.
      return select('at > ? AND at <= ?', now - 2 * 86_400_000, now).filter(entry => localIso(entry.at, timezone).startsWith(day));
    },
    since: (at) => select('at >= ?', at),
    byProviderId,
    forget: (texts) => {
      const topics = texts.map(text => text.trim()).filter(Boolean);
      if (!topics.length) return 0;
      const carries = holdsIn(topics);
      const carrying = sql.exec<{ id: string; text: string; reason: string | null }>('SELECT id, text, reason FROM told_today').toArray().filter(row => carries(row.text, row.reason));
      for (const { id } of carrying) sql.exec('DELETE FROM told_today WHERE id = ?', id);
      return carrying.length;
    },
    prune: (now) => {
      const n = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM told_today WHERE at < ?', now - TOLD_KEPT_MS).one().n;
      sql.exec('DELETE FROM told_today WHERE at < ?', now - TOLD_KEPT_MS);
      return n;
    },
  };
};

const SURFACE: Readonly<Record<ToldSurface, string>> = { app: 'app', whatsapp: 'WhatsApp', imessage: 'iMessage', email: 'email', push: 'push', telegram: 'Telegram' };
const VERB: Readonly<Record<ToldKind, string>> = { said: 'Waldo said', did: 'Waldo did', declined: 'Waldo chose not to', reply: 'Owner replied', reaction: 'Owner reacted', edit: 'Owner edited', undo: 'Owner undid' };
// The run context's standing section: today on the owner's clock, oldest first, every row. A row about another names it by time.
export const toldTodaySection = (rows: readonly ToldRow[], timezone: string): string => {
  if (!rows.length) return 'Told today: nothing yet.';
  const clock = (at: number) => localIso(at, timezone).slice(11, 16);
  const byId = new Map(rows.map(entry => [entry.id, entry]));
  return ['Told today (everything Waldo said or did on any surface, and what the owner said back), oldest first:', ...rows.map(entry => {
    const about = entry.refersTo ? byId.get(entry.refersTo) : undefined;
    const where = entry.surface ? ` on ${SURFACE[entry.surface]}` : '';
    const target = about ? ` (to Waldo's ${clock(about.at)} message)` : '';
    const why = entry.reason ? ` because ${entry.reason}` : '';
    return `- ${clock(entry.at)} ${VERB[entry.kind]}${where}${target}: ${entry.text}${why}`;
  })].join('\n');
};

export type MessageFeedback = Readonly<{ toldId: string; at: number; surface: ToldSurface | null; text: string;
  reactions: readonly string[]; edits: readonly string[]; undone: boolean; replied: boolean; ignored: boolean; unseen: boolean }>;
// What the owner did that this record does not hold, from the inbox (message-outcomes.ts): wrote in a chat, decided a card, opened
// the app. Writing and deciding answer a message; opening the app does not.
export type OwnerAct = Readonly<{ at: number; kind: 'wrote' | 'decided' | 'opened' }>;
export const answersMessage = (act: OwnerAct): boolean => act.kind !== 'opened';
// What the weekly review turns into preferences and skills: each message Waldo sent and what the owner did about it. A message is
// ignored when the owner neither wrote nor decided anything, on any surface, for IGNORED_AFTER_MS after it arrived, and unseen
// instead when they could not have seen it in that time (message-sight.ts).
export const feedbackOn = (rows: readonly ToldRow[], now: number, acts: readonly OwnerAct[], unseen: ReadonlySet<string> = new Set()): readonly MessageFeedback[] => {
  const ownerRows = rows.filter(entry => entry.actor === 'owner');
  return rows.filter(entry => entry.actor === 'waldo' && entry.kind !== 'declined').map(sent => {
    const about = ownerRows.filter(entry => entry.refersTo === sent.id);
    const spokeAfter = [...ownerRows, ...acts.filter(answersMessage)].some(entry => entry.at > sent.at && entry.at <= sent.at + IGNORED_AFTER_MS);
    const silent = sent.kind === 'said' && !spokeAfter && now - sent.at >= IGNORED_AFTER_MS;
    return { toldId: sent.id, at: sent.at, surface: sent.surface, text: sent.text,
      reactions: about.filter(entry => entry.kind === 'reaction').map(entry => entry.text),
      edits: about.filter(entry => entry.kind === 'edit').map(entry => entry.text),
      undone: about.some(entry => entry.kind === 'undo'),
      replied: about.some(entry => entry.kind === 'reply'),
      ignored: silent && !unseen.has(sent.id), unseen: silent && unseen.has(sent.id) };
  });
};

// The loop's read port (tasks/loop-ports.ts on the loop branch): today's rows as the loop's ToldEntry shape. Kept structural so
// neither branch imports the other.
export type LoopToldEntry = Readonly<{ at: number; surface: string; words: string; kind: 'said' | 'did' | 'owner_replied' | 'reaction'; declined?: true }>;
const LOOP_KIND: Readonly<Record<ToldKind, LoopToldEntry['kind']>> = { said: 'said', did: 'did', declined: 'did', reply: 'owner_replied', edit: 'owner_replied', undo: 'owner_replied', reaction: 'reaction' };
export const loopToldToday = (store: ToldTodayStore) => ({
  async today(zone: string, now: number): Promise<readonly LoopToldEntry[]> {
    return store.readDay(now, zone).map(entry => ({ at: entry.at, surface: entry.surface ?? 'none', kind: LOOP_KIND[entry.kind], words: loopWords(entry),
      ...(entry.kind === 'declined' ? { declined: true as const } : {}) }));
  },
});
// The rows a message Waldo said may be on the owner's chain as: the app's own row, named by the app message id the send reports
// (a chat's copy of an app message names that row too), or the row a chat's delivery wrote (delivered-on-chain.ts).
const COPY = /^(?:whatsapp|imessage)-copy:/;
const chainRowsOf = (entry: ToldRow): readonly string[] => {
  if (entry.kind !== 'said') return [];
  const record = entry.id.startsWith('outbox:') ? entry.id.slice('outbox:'.length) : null;
  return [...entry.providerIds, ...(entry.id.startsWith('app:') ? [entry.id.slice('app:'.length)] : []),
    ...(record === null ? [] : COPY.test(record) ? [record.replace(COPY, '')] : [`delivered:${record}`])];
};
// The loop's port, where the run reads the owner's chain as its history: a message Waldo said that the run is sure to read there
// as a row (surelyShown) is left out here, once is enough. Everything else stays: one the window may have passed, one a summary
// now carries, actions, choices not to act, the owner's replies and reactions. `chain` loads what the run loads; a read that
// fails leaves Told today whole, and says so.
export const loopToldTodayOnChain = (store: ToldTodayStore, chain: () => Promise<ChainRead | undefined>, settings: CompactionSettings, unread: () => void) => ({
  async today(zone: string, now: number): Promise<readonly LoopToldEntry[]> {
    const rows = store.readDay(now, zone);
    let shown: ReadonlySet<string> = new Set();
    if (rows.some(entry => chainRowsOf(entry).length)) {
      try { const read = await chain(); if (read) shown = surelyShown(read.entries, read.leafId, settings); } catch { unread(); }
    }
    return loopToldToday({ ...store, readDay: () => rows.filter(entry => !chainRowsOf(entry).some(id => shown.has(id))) }).today(zone, now);
  },
});
const loopWords = (entry: ToldRow): string => entry.kind === 'declined' ? `chose not to: ${entry.text}${entry.reason ? ` because ${entry.reason}` : ''}`
  : entry.kind === 'edit' ? `edited to: ${entry.text}` : entry.kind === 'undo' ? 'undid it' : entry.text;

// told_today: every row of the owner's day, oldest first, in the words a run reads, a page at a time. A run's own message
// shows the newest "chose not to" note and names this read for the earlier ones; the page size is paging, not a cap.
export const TOLD_PAGE = 50;
export const toldTodayTool = (store: () => ToldTodayStore, clock: OwnerClock): ToolHandler<ToldTodayArgs, unknown, ToolDispatcherContext> => ({
  name: 'told_today',
  description: "Today's told-today record whole, oldest first: what Waldo said, did and chose not to do (with why), and what the owner said back. Pages: pass next_cursor back until it is null.",
  schema: toldTodayArgsSchema,
  trigger_allowlist: triggerTypeSchema.options.filter(trigger => TOOL_PERMISSIONS[trigger].includes('told_today')),
  autonomy_gated: false,
  async handle(args) {
    const rows = store().readDay(clock.now().getTime(), clock.timezone), from = args.cursor ?? 0;
    const entries = rows.slice(from, from + TOLD_PAGE).map(entry => `${localIso(entry.at, clock.timezone).slice(11, 16)} ${entry.actor === 'owner' ? 'owner' : 'Waldo'} ${entry.kind}${entry.surface ? ` on ${entry.surface}` : ''}: ${loopWords(entry)}`);
    return { ok: true, data: { entries, total: rows.length, next_cursor: from + TOLD_PAGE < rows.length ? from + TOLD_PAGE : null }, source_taint: null };
  },
});
