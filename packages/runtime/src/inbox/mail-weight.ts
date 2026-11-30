import { inboxDedupeKey, TOOL_PERMISSIONS, triggerTypeSchema, weighMailArgsSchema, type ToolHandler, type ToolName, type WeighMailArgs } from '@waldo/contracts';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import type { OwnerClock } from '../tools/live/get-context';
import type { InboxPort } from './store';

// Weight's mail input: Waldo's estimate, in minutes, of the work one mail asks of the owner, and why, one row per message.
// The model judges the minutes (who sent it, the deadline, how fast the owner usually answers such mail, what they push
// back on); code only sums them per local day for Weight, where the formula lives (health/scores/weight.ts). The day is the
// one the mail asks work on: its deadline's day when the model names one, otherwise the day it arrived. An owner's own
// figure holds: Waldo's later estimates do not overwrite it. Every change keeps a revision row. Rows are kept ninety days
// (Weight reads the owner's own past days against today) and go with a forget of their thread or a withdrawal of the
// account. Only per-day minute totals leave this module; the reason never reaches a log, the health plane or memory.
export const MAIL_WEIGHT_KEPT_MS = 90 * 24 * 3_600_000;
export type MailWeightBy = 'waldo' | 'owner';
export type MailWeight = Readonly<{ account: string; message_id: string; thread_id: string; day: string; minutes: number; reason: string; due_at: number | null; by: MailWeightBy; at: number }>;
export type MailWeightInput = Readonly<{ account: string; message_id: string; thread_id: string; received_at: number; minutes: number; reason: string; due_at?: number; by: MailWeightBy }>;

const localDay = (at: number, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

export const mailWeightBook = (sql: SqlStorage, now: () => number = Date.now) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS mail_weight (account TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL, day TEXT NOT NULL,
    minutes INTEGER NOT NULL, reason TEXT NOT NULL, due_at INTEGER, by TEXT NOT NULL CHECK (by IN ('waldo', 'owner')), at INTEGER NOT NULL, PRIMARY KEY (account, message_id))`);
  sql.exec('CREATE INDEX IF NOT EXISTS mail_weight_day ON mail_weight (day)');
  sql.exec(`CREATE TABLE IF NOT EXISTS mail_weight_revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    minutes INTEGER NOT NULL, reason TEXT NOT NULL, due_at INTEGER, by TEXT NOT NULL, at INTEGER NOT NULL)`);
  const weighed = (account: string, messageId: string): MailWeight | null =>
    sql.exec<MailWeight>('SELECT * FROM mail_weight WHERE account = ? AND message_id = ?', account.toLowerCase(), messageId).toArray()[0] ?? null;
  return {
    weighed,
    // 'owner_holds': the owner's own figure stands, and Waldo's estimate is not written.
    weigh(input: MailWeightInput, timeZone: string): 'written' | 'owner_holds' {
      const account = input.account.toLowerCase(), at = now();
      if (input.by === 'waldo' && weighed(account, input.message_id)?.by === 'owner') return 'owner_holds';
      const day = localDay(input.due_at ?? input.received_at, timeZone), due = input.due_at ?? null;
      sql.exec(`INSERT INTO mail_weight (account, message_id, thread_id, day, minutes, reason, due_at, by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account, message_id) DO UPDATE SET thread_id = excluded.thread_id, day = excluded.day, minutes = excluded.minutes, reason = excluded.reason,
        due_at = excluded.due_at, by = excluded.by, at = excluded.at`, account, input.message_id, input.thread_id, day, input.minutes, input.reason, due, input.by, at);
      sql.exec('INSERT INTO mail_weight_revisions (account, message_id, thread_id, minutes, reason, due_at, by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        account, input.message_id, input.thread_id, input.minutes, input.reason, due, input.by, at);
      return 'written';
    },
    revisions: (account: string, messageId: string): readonly Readonly<{ minutes: number; reason: string; by: MailWeightBy; at: number }>[] =>
      sql.exec<{ minutes: number; reason: string; by: MailWeightBy; at: number }>('SELECT minutes, reason, by, at FROM mail_weight_revisions WHERE account = ? AND message_id = ? ORDER BY id', account.toLowerCase(), messageId).toArray(),
    // Minutes per local day, inclusive; a day with nothing weighed is absent, never zero.
    minutesByDay: (fromDay: string, toDay: string): ReadonlyMap<string, number> =>
      new Map(sql.exec<{ day: string; minutes: number }>('SELECT day, SUM(minutes) AS minutes FROM mail_weight WHERE day >= ? AND day <= ? GROUP BY day', fromDay, toDay).toArray().map(row => [row.day, row.minutes])),
    forgetThread(threadId: string): void {
      sql.exec('DELETE FROM mail_weight WHERE thread_id = ?', threadId);
      sql.exec('DELETE FROM mail_weight_revisions WHERE thread_id = ?', threadId);
    },
    forgetAccount(account: string): void {
      sql.exec('DELETE FROM mail_weight WHERE account = ?', account.toLowerCase());
      sql.exec('DELETE FROM mail_weight_revisions WHERE account = ?', account.toLowerCase());
    },
    // A literal forget: every row, and its history, whose reason carries a topic the owner asked to forget.
    forgetCarrying(carries: (text: string) => boolean): void {
      const gone = sql.exec<{ account: string; message_id: string; reason: string }>('SELECT account, message_id, reason FROM mail_weight_revisions').toArray().filter(row => carries(row.reason));
      for (const row of gone) {
        sql.exec('DELETE FROM mail_weight WHERE account = ? AND message_id = ?', row.account, row.message_id);
        sql.exec('DELETE FROM mail_weight_revisions WHERE account = ? AND message_id = ?', row.account, row.message_id);
      }
    },
    prune(): void {
      const before = now() - MAIL_WEIGHT_KEPT_MS;
      sql.exec('DELETE FROM mail_weight WHERE at < ?', before);
      sql.exec('DELETE FROM mail_weight_revisions WHERE at < ?', before);
    },
    erase(): void { sql.exec('DELETE FROM mail_weight'); sql.exec('DELETE FROM mail_weight_revisions'); },
  };
};
export type MailWeightBook = ReturnType<typeof mailWeightBook>;

// The mail fact under its exact dedupe key.
export const mailFactOf = (inbox: Pick<InboxPort, 'withKey'>, account: string, messageId: string) => {
  const fact = inbox.withKey(inboxDedupeKey.mail(account, messageId));
  return fact?.body?.kind === 'mail' && fact.body.message_id === messageId && fact.body.account === account.toLowerCase() ? { ...fact, body: fact.body } : null;
};

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter(trigger => TOOL_PERMISSIONS[trigger].includes(name));
// The owner's figure is theirs only when their own words this turn carry it; otherwise it is Waldo's estimate.
const ownerSaid = (minutes: number, ctx?: ToolDispatcherContext): boolean =>
  ctx?.ownerMessage?.words !== undefined && new RegExp(`(^|\\D)${minutes}(\\D|$)`).test(ctx.ownerMessage.words);

export const weighMailHandler = (book: MailWeightBook, inbox: Pick<InboxPort, 'withKey'>, clock: OwnerClock): ToolHandler<WeighMailArgs, unknown, ToolDispatcherContext> => ({
  name: 'weigh_mail',
  description: "Record your estimate, in minutes (0 to 240), of the work one mail asks of the owner, with the reason in words: who sent it, any deadline (due_at), how fast they usually answer such mail. Weight sums these per day. owner_said when the owner gave the figure themselves.",
  schema: weighMailArgsSchema,
  trigger_allowlist: allowlist('weigh_mail'),
  autonomy_gated: false,
  async handle(args, ctx) {
    const fact = mailFactOf(inbox, args.account, args.message_id);
    if (!fact) return { ok: false, code: 'not_found', error: 'No mail with that message_id on that account has arrived; take both from the mail fact.', source_taint: null };
    const by: 'waldo' | 'owner' = args.owner_said === true && ownerSaid(args.minutes, ctx) ? 'owner' : 'waldo';
    const due = args.due_at === undefined ? undefined : Date.parse(args.due_at);
    const state = book.weigh({ account: args.account, message_id: args.message_id, thread_id: fact.body.thread_id, received_at: fact.occurred_at || fact.received_at,
      minutes: args.minutes, reason: args.reason, by, ...(due === undefined ? {} : { due_at: due }) }, clock.timezone);
    const row = book.weighed(args.account, args.message_id)!;
    return { ok: true, data: { state, day: row.day, minutes: row.minutes, by: row.by }, source_taint: null };
  },
});
