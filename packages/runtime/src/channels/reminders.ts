import {
  cancelReminderArgsSchema, listRemindersArgsSchema, setReminderArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema,
  type ScheduleRecurrence, type CancelReminderArgs, type ListRemindersArgs, type ScheduleEntry, type SetReminderArgs, type ToolHandler, type ToolName,
} from '@waldo/contracts';
import { nextOccurrence, UnreadableScheduleRowError, type Scheduler } from '../scheduler/multiplexer';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { ownerAsked } from './owner-asked';
import type { OwnerClock } from '../tools/live/get-context';

// outside: set in a turn that had read outside text, so the note may carry that text's words, not the owner's.
// asked: set by set_reminder on the owner's own words (approvals' ownerAsked), so when it fires it is their ask, made earlier.
type Reminder = Readonly<{ id: string; note: string; at: string; repeat: SetReminderArgs['repeat']; cron?: string; outside?: true }>;

export type ReminderBook = Readonly<{
  set(args: SetReminderArgs, written?: Readonly<{ outside?: boolean; asked?: boolean }>): Promise<Reminder>;
  list(): readonly Reminder[];
  // Reminders kept in a form this version cannot read: left out of list(), but they still exist.
  unreadable(): number;
  cancel(id: string): Promise<boolean>;
  cancelAll(): Promise<number>;
  note(id: string): string | null;
  outside(id: string): boolean;
  asked(id: string): boolean;
  fired(entry: ScheduleEntry): void;
}>;

// UNDOABLE_INWARD's runaway backstop, not a judgment count: reminders set after outside text over a rolling day, one per heartbeat
// slot as SELF_LOOPS_PER_DAY. Each fires a model run and a message, so past it a reminder that would go ahead with no card goes on
// the owner's card instead. The log holds times only and is its own, so a reminder that fires or is cancelled still counts.
export const OUTSIDE_REMINDERS_PER_DAY = 48;
const OUTSIDE_SET_KEPT_MS = 86_400_000;
export const outsideRemindersSince = (sql: SqlStorage, since: number): number =>
  sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'reminder_outside_set'").one().n
    ? sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM reminder_outside_set WHERE at > ?', since).one().n : 0;

// Owner reminders ride the DO scheduler (kind 'reminder'); the note text lives beside it
// because schedule payloads carry refs only.
export const reminderBook = (sql: SqlStorage, scheduler: Scheduler, clock: OwnerClock, newId: () => string): ReminderBook => {
  sql.exec('CREATE TABLE IF NOT EXISTS reminder_notes (id TEXT PRIMARY KEY, note TEXT NOT NULL, created_at INTEGER NOT NULL)');
  // The reminders whose note was written in a turn that had read outside text; a row here goes when its note does.
  sql.exec('CREATE TABLE IF NOT EXISTS reminder_outside (id TEXT PRIMARY KEY)');
  // The reminders the owner asked for in their own words; a row here goes when its note does.
  sql.exec('CREATE TABLE IF NOT EXISTS reminder_asked (id TEXT PRIMARY KEY)');
  const local = (at: number) => localIso(at, clock.timezone);
  const toReminder = (row: { id: string; note: string; due_at: number; recurrence_json: string | null; outside: number }): Reminder =>
    ({ id: row.id, note: row.note, at: local(row.due_at), ...repeatFromRecurrence(row.recurrence_json === null ? null : JSON.parse(row.recurrence_json) as ScheduleRecurrence), ...(row.outside ? { outside: true as const } : {}) });
  const forget = (id: string) => { sql.exec('DELETE FROM reminder_outside WHERE id = ?', id); sql.exec('DELETE FROM reminder_asked WHERE id = ?', id); };
  return {
    async set({ note, at, repeat, cron }, written) {
      const now = clock.now().getTime();
      const due = localToEpoch(at, clock.timezone);
      if (repeat === 'none' && due <= now) throw new Error(`${at} is already past in ${clock.timezone}`);
      const recurrence = reminderRecurrence(repeat, at, clock.timezone, cron);
      const start = localIso(due, clock.timezone) === at ? due : localToEpoch(`${at.slice(0, 10)}T00:00`, clock.timezone);
      const first = recurrence === null ? due : nextOccurrence(recurrence, Math.max(now, start - 1));
      const id = `reminder:${newId()}`;
      sql.exec('INSERT INTO reminder_notes (id, note, created_at) VALUES (?, ?, ?)', id, note, now);
      if (written?.outside === true) sql.exec('INSERT INTO reminder_outside (id) VALUES (?)', id);
      else if (written?.asked === true) sql.exec('INSERT INTO reminder_asked (id) VALUES (?)', id);
      let entry: ScheduleEntry;
      try {
        entry = await scheduler.schedule({
          id, kind: 'reminder', payloadRefs: { reminder_id: id },
          occurrenceAt: first, dueAt: first, recurrence,
        });
      } catch (error) {
        sql.exec('DELETE FROM reminder_notes WHERE id = ?', id);
        forget(id);
        try { await scheduler.cancel(id); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Reminder scheduling and cleanup failed');
        }
        throw error;
      }
      if (written?.outside === true) {
        sql.exec('CREATE TABLE IF NOT EXISTS reminder_outside_set (at INTEGER NOT NULL)');
        sql.exec('DELETE FROM reminder_outside_set WHERE at <= ?', now - OUTSIDE_SET_KEPT_MS);
        sql.exec('INSERT INTO reminder_outside_set (at) VALUES (?)', now);
      }
      return { id, note, at: local(entry.due_at), repeat, ...(cron === undefined ? {} : { cron }), ...(written?.outside === true ? { outside: true as const } : {}) };
    },
    // A reminder row this Worker cannot read stays out of the list, which feeds prompts, rather than failing them.
    list() {
      return sql.exec<{ id: string; note: string; due_at: number; recurrence_json: string | null; outside: number }>(
        "SELECT s.id, n.note, s.due_at, s.recurrence_json, o.id IS NOT NULL AS outside FROM schedule s JOIN reminder_notes n ON n.id = s.id LEFT JOIN reminder_outside o ON o.id = s.id WHERE s.kind = 'reminder' ORDER BY s.due_at",
      ).toArray().filter(row => scheduler.lookup(row.id).state === 'entry').map(toReminder);
    },
    unreadable() {
      return sql.exec<{ id: string }>("SELECT s.id FROM schedule s JOIN reminder_notes n ON n.id = s.id WHERE s.kind = 'reminder'")
        .toArray().filter(row => scheduler.lookup(row.id).state === 'unreadable').length;
    },
    async cancel(id) {
      const known = scheduler.read(id)?.kind === 'reminder';
      if (known) await scheduler.cancel(id);
      // A fired reminder whose check-back is still queued has no schedule row; deleting its note stops that send.
      const queued = sql.exec('DELETE FROM reminder_notes WHERE id = ? RETURNING id', id).toArray().length > 0;
      forget(id);
      return known || queued;
    },
    async cancelAll() {
      sql.exec('DELETE FROM reminder_notes');
      sql.exec('DELETE FROM reminder_outside');
      sql.exec('DELETE FROM reminder_asked');
      return scheduler.cancelKind('reminder');
    },
    note(id) {
      return sql.exec<{ note: string }>('SELECT note FROM reminder_notes WHERE id = ?', id).toArray()[0]?.note ?? null;
    },
    outside(id) {
      return sql.exec('SELECT 1 FROM reminder_outside WHERE id = ?', id).toArray().length > 0;
    },
    asked(id) {
      return sql.exec('SELECT 1 FROM reminder_asked WHERE id = ?', id).toArray().length > 0;
    },
    fired(entry) {
      if (entry.recurrence !== null) return;
      sql.exec('DELETE FROM reminder_notes WHERE id = ?', entry.id);
      forget(entry.id);
    },
  };
};

export function reminderRecurrence(repeat: SetReminderArgs['repeat'], at: string, timezone: string, cron?: string): ScheduleRecurrence | null {
  const time = at.slice(11);
  if (repeat === 'none') return null;
  if (repeat === 'cron') {
    if (cron === undefined) throw new Error('cron recurrence needs a cron expression');
    return { type: 'cron', expression: cron, timezone };
  }
  if (repeat === 'weekly') return { type: 'weekly_local', time, timezone, weekday: new Date(`${at.slice(0, 10)}T00:00:00Z`).getUTCDay() };
  return { type: repeat === 'weekdays' ? 'weekdays_local' : 'daily_local', time, timezone };
}

function repeatFromRecurrence(recurrence: ScheduleRecurrence | null): Pick<Reminder, 'repeat' | 'cron'> {
  if (recurrence === null) return { repeat: 'none' };
  if (recurrence.type === 'cron') return { repeat: 'cron', cron: recurrence.expression };
  if (recurrence.type === 'daily_local') return { repeat: 'daily' };
  if (recurrence.type === 'weekdays_local') return { repeat: 'weekdays' };
  if (recurrence.type === 'weekly_local') return { repeat: 'weekly' };
  throw new Error(`Unsupported reminder recurrence: ${recurrence.type}`);
}

const DAY_MS = 24 * 60 * 60_000;
export const nextAfter = (due: number, now: number) => (due > now ? due : due + Math.ceil((now - due + 1) / DAY_MS) * DAY_MS);

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes(name));

// '' when every reminder can be read, so the ledger reads exactly as before.
export const unreadableRemindersLine = (count: number): string =>
  count === 0 ? '' : `${count} more reminder${count === 1 ? ' was' : 's were'} saved in a form this version can't read. They are kept, and this version can't show or change them one by one; cancelling all reminders removes them too.`;

export const reminderHandlers = (book: ReminderBook) => [
  {
    name: 'set_reminder',
    description: "Set a reminder or recurring routine for the owner. It fires at that local time and you message them then. Use get_context first if you need today's date.",
    schema: setReminderArgsSchema,
    trigger_allowlist: allowlist('set_reminder'),
    autonomy_gated: false,
    mutates_state: true,
    async handle(args: SetReminderArgs, ctx?: ToolDispatcherContext) {
      try {
        // Only a one-off reminder carries the owner's ask: a repeating one would hold it with no end, as a standing grant would.
        return { ok: true, data: await book.set(args, { outside: ctx?.toolArgSourceTaint === 'external', asked: args.repeat === 'none' && ownerAsked(ctx) }), source_taint: null };
      } catch (error) {
        return { ok: false, code: 'invalid_args', error: error instanceof Error ? error.message : String(error) };
      }
    },
  } satisfies ToolHandler<SetReminderArgs, Reminder, ToolDispatcherContext>,
  {
    name: 'list_reminders',
    description: "The owner's pending reminders and routines, soonest first.",
    schema: listRemindersArgsSchema,
    trigger_allowlist: allowlist('list_reminders'),
    autonomy_gated: false,
    async handle() {
      const unreadable = book.unreadable(), reminders = book.list();
      // A reminder set while reading outside content may carry that content's words, so listing it taints the rest of the turn.
      return { ok: true, data: { reminders, ...(unreadable > 0 ? { unreadable } : {}) }, source_taint: reminders.some(reminder => reminder.outside) ? 'external' as const : null };
    },
  } satisfies ToolHandler<ListRemindersArgs, { reminders: readonly Reminder[]; unreadable?: number }, ToolDispatcherContext>,
  {
    name: 'cancel_reminder',
    description: "Cancel one reminder by id, or all of the owner's reminders with all: true.",
    schema: cancelReminderArgsSchema,
    trigger_allowlist: allowlist('cancel_reminder'),
    autonomy_gated: false,
    mutates_state: true,
    async handle({ id, all }) {
      if (all === true) return { ok: true, data: { cancelled: await book.cancelAll() }, source_taint: null };
      if (id === undefined) return { ok: false, code: 'invalid_args', error: 'Supply a reminder id or all: true.' };
      try {
        // What was cancelled rides the result, since the note is deleted with it: the owner's receipt quotes it.
        const reminder = book.list().find((entry) => entry.id === id);
        const note = reminder?.note ?? book.note(id);
        const cancelled = await book.cancel(id);
        return { ok: true, data: { id, cancelled, ...(cancelled && note !== null ? { note, ...(reminder ? { at: reminder.at } : {}) } : {}) }, source_taint: null };
      } catch (error) {
        // Retrying cannot help: nothing was cancelled, and this version will never read the row.
        if (error instanceof UnreadableScheduleRowError) return { ok: false, code: 'rejected', error: "That reminder is stored in a form this version can't read, so it can't be cancelled here. Nothing was changed." };
        throw error;
      }
    },
  } satisfies ToolHandler<CancelReminderArgs, { id: string; cancelled: boolean; note?: string; at?: string } | { cancelled: number }, ToolDispatcherContext>,
];

export function localIso(at: number, timezone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function localToEpoch(local: string, timezone: string): number {
  const [date, time] = local.split('T') as [string, string];
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, min] = time.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, m - 1, d, h, min);
  let guess = wall;
  for (let i = 0; i < 3; i += 1) {
    const shown = localIso(guess, timezone);
    const [sd, st] = shown.split('T') as [string, string];
    const [sy, sm, sdd] = sd.split('-').map(Number) as [number, number, number];
    const [sh, smin] = st.split(':').map(Number) as [number, number];
    const drift = Date.UTC(sy, sm - 1, sdd, sh, smin) - wall;
    if (drift === 0) return guess;
    guess -= drift;
  }
  return guess;
}
