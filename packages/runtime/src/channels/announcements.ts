import { z } from 'zod';
import { ANNOUNCEMENTS_TABLE_SCHEMA } from '../do-schema';
import { fenced } from '../prompt/turn-prompt';

// What's new: the Waldo team writes an announcement once (waldo.announcements, admin-only). On the first wake of each release,
// the owner's object reads the announcements for its environment and hands each new one to the loop as a fact, once. Code
// holds only the fences: the capability is live for this owner (its switch is on here and its prerequisites hold) and the owner
// has not turned feature news off. Whether it is relevant, how to put it and when are the loop's call. An environment the
// admin has not yet sent live is a dry run: the owner's object only reports whether it would be eligible.

// The release this owner's Waldo last finished a pass on (DO KV).
export const ANNOUNCEMENTS_CHECKED_KEY = 'announcements_checked_pass_v1';
// One pass per release and UTC day: a release gets its pass on its first wake, and an announcement created or sent live after a
// deploy reaches owners within a day without waiting for the next one.
export const announcementPassKey = (release: string | undefined, now: number): string => `${release ?? 'unknown'}:${new Date(now).toISOString().slice(0, 10)}`;
// After a directory read fails, the next try waits this long.
export const ANNOUNCEMENTS_RETRY_KEY = 'announcements_retry_at_v1';
export const ANNOUNCEMENTS_RETRY_MS = 60 * 60_000;

export const ANNOUNCEMENT_PREREQUISITES = ['app', 'whatsapp', 'imessage', 'google', 'health'] as const;
export type AnnouncementPrerequisite = (typeof ANNOUNCEMENT_PREREQUISITES)[number];

export const announcementSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  title: z.string().min(1).max(120),
  shipped: z.string().min(1).max(1000),
  why: z.string().min(1).max(1000),
  capability: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  requires: z.array(z.enum(ANNOUNCEMENT_PREREQUISITES)),
  live: z.boolean(),
});
export type Announcement = z.infer<typeof announcementSchema>;
export const announcementsFeedSchema = z.array(announcementSchema).max(20);

// What an admin writes once. The database checks the same shape and refuses anything else.
export const ANNOUNCEMENT_ENVIRONMENTS = ['preview', 'staging', 'production'] as const;
export const announcementDraftSchema = z.strictObject({
  id: announcementSchema.shape.id, release: z.string().min(1).max(64), title: announcementSchema.shape.title, shipped: announcementSchema.shape.shipped,
  why: announcementSchema.shape.why, capability: announcementSchema.shape.capability, requires: z.array(z.enum(ANNOUNCEMENT_PREREQUISITES)).max(5).default([]),
  environments: z.array(z.enum(ANNOUNCEMENT_ENVIRONMENTS)).min(1).max(3),
});
export type AnnouncementDraft = z.infer<typeof announcementDraftSchema>;
export const announcementReportSchema = z.strictObject({ live_in: z.array(z.string()), owners: z.number(), outcomes: z.record(z.string(), z.number()) });
export type AnnouncementReport = z.infer<typeof announcementReportSchema>;

// The outcome an owner's object reports for one announcement: one word, never text. not_live and opted_out are fences;
// eligible is a dry run or an announcement offered to the loop; messaged is a loop run that spoke with its fact in view. folded
// and skipped were the retired per-owner decision's.
export type AnnouncementOutcome = 'eligible' | 'not_live' | 'opted_out' | 'folded' | 'messaged' | 'skipped';


type Sql = Pick<SqlStorage, 'exec'>;
export type AnnouncementRow = Readonly<{ id: string; title: string; shipped: string; why: string; capability: string; requires: string; state: string; decided_at: number }>;
type Row = AnnouncementRow;
// card: offered to the loop and not yet spoken about (the state keeps its stored name); messaged: a run spoke with it in view.
export type AnnouncementState = 'card' | 'folded' | 'messaged' | 'skipped';
export const requiresOf = (row: Pick<Row, 'requires'>): readonly AnnouncementPrerequisite[] =>
  row.requires.split(',').filter((value): value is AnnouncementPrerequisite => (ANNOUNCEMENT_PREREQUISITES as readonly string[]).includes(value));

export const announcementBook = (sql: Sql) => {
  for (const statement of ANNOUNCEMENTS_TABLE_SCHEMA) sql.exec(statement);
  return {
    known: (): ReadonlySet<string> => new Set(sql.exec<{ id: string }>('SELECT id FROM announcements').toArray().map(row => row.id)),
    record(announcement: Announcement, state: AnnouncementState, at: number): void {
      sql.exec('INSERT INTO announcements (id, title, shipped, why, capability, requires, state, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
        announcement.id, announcement.title, announcement.shipped, announcement.why, announcement.capability, announcement.requires.join(','), state, at);
    },
    // Offered to the loop and not yet spoken about.
    offered: (): readonly string[] => sql.exec<{ id: string }>("SELECT id FROM announcements WHERE state = 'card' ORDER BY decided_at, id").toArray().map(row => row.id),
    // A loop run spoke with these in view: they count as told.
    spoke(ids: readonly string[]): readonly string[] {
      return ids.filter(id => sql.exec("UPDATE announcements SET state = 'messaged' WHERE id = ? AND state = 'card' RETURNING id", id).toArray().length > 0);
    },
    // What's new for this owner: what the team shipped that is live for them, decided on since `since`, newest first.
    recent: (since: number): readonly Pick<Row, 'id' | 'title' | 'shipped' | 'capability'>[] =>
      sql.exec<Pick<Row, 'id' | 'title' | 'shipped' | 'capability'>>('SELECT id, title, shipped, capability FROM announcements WHERE decided_at >= ? ORDER BY decided_at DESC, id', since).toArray(),
  };
};
export type AnnouncementBook = ReturnType<typeof announcementBook>;

// A switch is on when it is set to anything but off. Switches here are strings: '1', 'on', or a number.
export const switchOn = (value: string | undefined): boolean => value !== undefined && !['', '0', 'off', 'false'].includes(value.trim().toLowerCase());

// For "what's new?": the ledger names what the team shipped for this owner in the last 30 days, so Waldo answers from what is
// live for them and never from plans. Nothing at all when nothing is that recent.
export const WHATS_NEW_WINDOW_MS = 30 * 24 * 60 * 60_000;
// Every owner turn carries this, so it is bounded (ContextBudget.whatsNewChars) on the copy as quoted into the prompt, where
// escaping can grow it: newest first with what shipped while that fits, then titles alone, then a count of the rest. Why each
// matters travels in the announcement's fact.
const WHATS_NEW_LABEL = 'product copy from the Waldo team';
export const whatsNewSection = (rows: readonly Pick<Row, 'id' | 'title' | 'shipped'>[], capChars: number): string => {
  if (rows.length === 0) return '';
  const shown: Array<Readonly<{ id: string; title: string; what_shipped?: string }>> = [];
  const quoted = (items: typeof shown) => fenced(WHATS_NEW_LABEL, JSON.stringify(items));
  for (const { id, title, shipped } of rows) {
    const item = [{ id, title, what_shipped: shipped }, { id, title }].find((candidate) => quoted([...shown, candidate]).length <= capChars);
    if (!item) break;
    shown.push(item);
  }
  const hidden = rows.length - shown.length;
  return `What's new: capabilities the Waldo team shipped recently that are live for this owner, for when they ask what's new.${quoted(shown)}${hidden ? `\n${hidden} more shipped in the last 30 days; they are not listed here.` : ''}`;
};

// What a pass did, as bounded codes for traces: never a word of the copy.
export type AnnouncementPassCode = 'checked' | 'fetch_failed' | 'nothing_new' | 'dry_run' | 'offered';

export type AnnouncementPassDeps = Readonly<{
  // The pass this is: the release, and the day, so an announcement created or sent live after a release is picked up within a
  // day.
  pass: string;
  // The pass this owner last finished; a pass is marked done only once everything in it settled.
  checkedPass(): string | undefined;
  markChecked(pass: string): void;
  fetch(): Promise<readonly Announcement[]>;
  book: AnnouncementBook;
  optedOut(): boolean;
  switchOn(capability: string): boolean;
  has(prerequisite: AnnouncementPrerequisite): Promise<boolean>;
  // Appends the announcement's fact to the owner's inbox, once per announcement (its dedupe key), and wakes the loop.
  offer(announcement: Announcement): void;
  transaction(work: () => void): void;
  // Off the owner's chain and best effort: a report never holds a turn or the owner's own state.
  report(id: string, outcome: AnnouncementOutcome): void;
  now(): number;
  chose(code: AnnouncementPassCode, detail?: string): void;
}>;

export const announcementFactKey = (id: string) => `announcement:${id}`;
// The observed signal that an offered announcement was told: a loop run that spoke with its fact among the facts it read
// (factIds, the inbox seqs as the loop names them). Returns the ids it marked told.
export const announcementsSpoken = (book: AnnouncementBook, factSeq: (key: string) => number | null, factIds: readonly string[]): readonly string[] => {
  const shown = new Set(factIds);
  return book.spoke(book.offered().filter(id => { const seq = factSeq(announcementFactKey(id)); return seq !== null && shown.has(String(seq)); }));
};
export const runAnnouncementPass = async (deps: AnnouncementPassDeps): Promise<AnnouncementPassCode> => {
  if (deps.checkedPass() === deps.pass) return 'checked';
  let feed: readonly Announcement[];
  try { feed = await deps.fetch(); } catch { deps.chose('fetch_failed'); return 'fetch_failed'; }
  const known = deps.book.known();
  const fresh = feed.filter(announcement => !known.has(announcement.id));
  const reports: [string, AnnouncementOutcome][] = [];
  const liveFor = async (announcement: Announcement) => deps.switchOn(announcement.capability)
    && (await Promise.all(announcement.requires.map(prerequisite => deps.has(prerequisite)))).every(Boolean);
  const optedOut = deps.optedOut();
  const offered: Announcement[] = [];
  for (const announcement of fresh) {
    // Feature news off is honoured before anything else. Nothing is kept, so turning it back on lets the owner hear what is
    // still new.
    if (optedOut) reports.push([announcement.id, 'opted_out']);
    else if (!(await liveFor(announcement))) reports.push([announcement.id, 'not_live']);
    else { reports.push([announcement.id, 'eligible']); if (announcement.live) offered.push(announcement); }
  }
  const now = deps.now();
  if (offered.length) deps.transaction(() => { for (const announcement of offered) { deps.offer(announcement); deps.book.record(announcement, 'card', now); } });
  for (const [id, outcome] of reports) deps.report(id, outcome);
  deps.markChecked(deps.pass);
  const code: AnnouncementPassCode = fresh.length === 0 ? 'nothing_new' : offered.length ? 'offered' : 'dry_run';
  deps.chose(code, String(fresh.length));
  return code;
};
