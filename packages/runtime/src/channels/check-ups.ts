import {
  CHECK_UP_PUSH_ANSWERS, checkUpSettingsSchema, DEFAULT_CHECK_UP_SETTINGS, recordCheckUpArgsSchema, setCheckUpsArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema,
  type CheckUpNever, type CheckUpSettings, type RecordCheckUpArgs, type RecordCheckUpResult, type SetCheckUpsArgs, type SetCheckUpsResult,
  type ToolHandler, type ToolName,
} from '@waldo/contracts';
import { localDay, SEED_GRACE_MS, zonedMinute, type LoopJobs } from '../tasks/loop-jobs';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { FIRST_LOOK_TEXT } from '../onboarding/first-run';
import { quoted } from '../prompt/turn-prompt';

type Sql = Pick<SqlStorage, 'exec'>;

// A check-up wakes the loop this long after its event ends: long enough for the watch to sync and meeting notes to land.
export const CHECK_UP_DELAY_MS = 30 * 60_000;
// Events ending this far ahead get their wake now; later ones on a later pass.
const AHEAD_MS = 36 * 60 * 60_000;
export const CHECK_UP_PREFIX = 'check_up:';
// The answers a check-up offers when no source settled it; the phone shows them as the notification's own buttons.
export const CHECK_UP_REPLIES = CHECK_UP_PUSH_ANSWERS;
// Whether a message's answers are the check-up's own, which the notification can carry as buttons.
export const asksCheckUp = (replies: readonly string[] | undefined): boolean =>
  replies !== undefined && replies.length === CHECK_UP_REPLIES.length && replies.every((reply, index) => reply.toLowerCase() === CHECK_UP_REPLIES[index]!.toLowerCase());
const PHONE_ACCOUNT = 'phone';

export type CheckUpEvent = Readonly<{ account: string; event_id: string; title: string; starts_at: string | null; ends_at: string; end: number }>;
type Recorded = Readonly<{ event_id: string; title: string; category: string; outcome: string; basis: string; sources: string; summary: string; recorded_at: number; outside: number }>;

// A calendar time as an instant: one with an offset is exact, one without is the owner's wall clock, and a date alone (an
// all-day event) has no end to check up after.
const instant = (value: string | null, zone: string): number | null => {
  if (!value || value.length <= 10) return null;
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(value)) { const at = Date.parse(value); return Number.isFinite(at) ? at : null; }
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(value);
  return parts ? zonedMinute(parts[1]!, Number(parts[2]) * 60 + Number(parts[3]), zone) : null;
};

// Google names a recurring event's instances `<series id>_<start>`; the phone and one-off events carry no such suffix.
const seriesOf = (eventId: string): string => eventId.split('_')[0]!;

export const checkUpBook = (sql: Sql, now: () => number) => {
  sql.exec('CREATE TABLE IF NOT EXISTS check_up_settings (id INTEGER PRIMARY KEY CHECK (id = 1), settings TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS check_up_never (event_id TEXT PRIMARY KEY, title TEXT NOT NULL, series INTEGER NOT NULL, created_at INTEGER NOT NULL)');
  sql.exec(`CREATE TABLE IF NOT EXISTS check_up_outcomes (event_id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, outcome TEXT NOT NULL,
    basis TEXT NOT NULL, sources TEXT NOT NULL, summary TEXT NOT NULL, recorded_at INTEGER NOT NULL, outside INTEGER NOT NULL DEFAULT 0)`);
  // outside: the record was made in a run that had read other people's words, so later runs read its summary as data.
  const columns = new Set(sql.exec<{ name: string }>('PRAGMA table_info(check_up_outcomes)').toArray().map(column => column.name));
  if (!columns.has('outside')) sql.exec('ALTER TABLE check_up_outcomes ADD COLUMN outside INTEGER NOT NULL DEFAULT 0');
  const settings = (): CheckUpSettings => {
    const row = sql.exec<{ settings: string }>('SELECT settings FROM check_up_settings WHERE id = 1').toArray()[0];
    if (!row) return DEFAULT_CHECK_UP_SETTINGS;
    const read = checkUpSettingsSchema.safeParse({ ...DEFAULT_CHECK_UP_SETTINGS, ...JSON.parse(row.settings) });
    return read.success ? read.data : DEFAULT_CHECK_UP_SETTINGS;
  };
  const never = (): CheckUpNever[] => sql.exec<{ event_id: string; title: string; series: number }>('SELECT event_id, title, series FROM check_up_never ORDER BY created_at')
    .toArray().map(row => ({ event_id: row.event_id, title: row.title, series: row.series === 1 }));
  return {
    settings,
    never,
    neverChecks: (eventId: string): boolean => never().some(entry => entry.event_id === eventId || (entry.series && seriesOf(entry.event_id) === seriesOf(eventId))),
    set(args: SetCheckUpsArgs): SetCheckUpsResult {
      const before = settings();
      const next: CheckUpSettings = { on: args.on ?? before.on, meetings: args.meetings ?? before.meetings, activity: args.activity ?? before.activity, other: args.other ?? before.other };
      sql.exec('INSERT INTO check_up_settings (id, settings) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET settings = excluded.settings', JSON.stringify(next));
      if (args.never) sql.exec('INSERT INTO check_up_never (event_id, title, series, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (event_id) DO UPDATE SET title = excluded.title, series = excluded.series',
        args.never.event_id, args.never.title, args.never.series ? 1 : 0, now());
      if (args.check_again) sql.exec('DELETE FROM check_up_never WHERE event_id = ?', args.check_again);
      return { settings: next, never: never() };
    },
    // The latest word on an event wins: the owner's tap replaces what a source suggested, and both stay in the conversation.
    record(args: RecordCheckUpArgs, outside = false): void {
      sql.exec(`INSERT INTO check_up_outcomes (event_id, title, category, outcome, basis, sources, summary, recorded_at, outside) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (event_id) DO UPDATE SET title = excluded.title, category = excluded.category, outcome = excluded.outcome, basis = excluded.basis,
        sources = excluded.sources, summary = excluded.summary, recorded_at = excluded.recorded_at, outside = excluded.outside`,
      args.event_id, args.title, args.category, args.outcome, args.basis, JSON.stringify(args.sources), args.summary, now(), outside ? 1 : 0);
    },
    today: (zone: string, at: number): readonly Recorded[] => sql.exec<Recorded>('SELECT * FROM check_up_outcomes WHERE recorded_at >= ? ORDER BY recorded_at', at - 36 * 60 * 60_000)
      .toArray().filter(row => localDay(row.recorded_at, zone) === localDay(at, zone)),
    // The newest version of each calendar event that ends from a little before now to a day and a half ahead, the same event
    // on Google and on the phone counted once (Google's kept). Cancelled events and all-day ones are left out.
    events(at: number, zone: string): readonly CheckUpEvent[] {
      const rows = sql.exec<{ seq: number; body: string }>("SELECT seq, body FROM inbox_facts WHERE kind = 'calendar' AND occurred_at >= ? ORDER BY seq", at - 2 * 24 * 60 * 60_000).toArray();
      const latest = new Map<string, { change: string; event: CheckUpEvent | null }>();
      for (const row of rows) {
        const body = JSON.parse(row.body) as { account: string; calendar_id: string; event_id: string; change: string; title: string; starts_at: string | null; ends_at: string | null };
        const end = instant(body.ends_at, zone);
        latest.set(JSON.stringify([body.account, body.calendar_id, body.event_id]), { change: body.change,
          event: end === null ? null : { account: body.account, event_id: body.event_id, title: body.title, starts_at: body.starts_at, ends_at: body.ends_at!, end } });
      }
      const seen = new Set<string>();
      return [...latest.values()].flatMap(entry => entry.change === 'cancelled' || entry.event === null ? [] : [entry.event])
        .filter(event => event.end > at - CHECK_UP_DELAY_MS - SEED_GRACE_MS && event.end <= at + AHEAD_MS)
        .sort((a, b) => Number(a.account === PHONE_ACCOUNT) - Number(b.account === PHONE_ACCOUNT))
        .filter(event => { const key = `${event.title.trim().toLowerCase()}|${instant(event.starts_at, zone)}|${event.end}`; if (seen.has(key)) return false; seen.add(key); return true; });
    },
  };
};
export type CheckUpBook = ReturnType<typeof checkUpBook>;

export const checkUpId = (event: CheckUpEvent): string => `${CHECK_UP_PREFIX}${event.event_id}@${event.ends_at}`;
const splitCheckUpId = (id: string): [string, string] => { const rest = id.slice(CHECK_UP_PREFIX.length), cut = rest.lastIndexOf('@'); return [rest.slice(0, cut), rest.slice(cut + 1)]; };

const GUIDE = [
  'This event ended about half an hour ago. Find out how it went from what you can read, then tell the owner in one short line, or ask them.',
  'First judge whether it deserves a check-up at all: one they declined or did not attend, or a placeholder, ends with nothing_to_send. If they are in another event right now, follow_up until it ends.',
  'When their check-up settings (the check-ups line) turn this one off, check-ups off, its kind off or the event never to be checked, still verify and record what you find with record_check_up, then end with nothing_to_send: only telling or asking them is off.',
  'Verify before you ask. Activity: request_phone_sync for health, then get_health over the event\'s window (a workout, steps, heart rate). A meeting, unless the owner turned meeting check-ups off: their notes in Granola or Wispr Flow (search_mcp_tools), follow-up or recap mail (search_communication), the calendar. Anything else: whatever reaches it (mail sent, place, screen time, the phone calendar, any connected app).',
  'When a source settles it, send a very short summary of what you saw. When an app that would have settled it is not connected, say so once and offer to set it up (connect_app).',
  `When nothing settles it, end with ask_owner and replies exactly ${JSON.stringify(CHECK_UP_REPLIES)}: their tap is their answer and wins over any source.`,
  'Never nag and never guilt: a missed event is said once, with an offer to move it. Record what you found with record_check_up (outcome asked when you asked).',
].join(' ');

const localClock = (at: number, zone: string) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
// The title is the calendar's text, which a stranger's invite writes: it is quoted as data.
export const checkUpNote = (event: CheckUpEvent, zone: string): string => {
  const starts = instant(event.starts_at, zone);
  return `Check-up due: ${JSON.stringify(event.title)} (${starts === null ? '' : `${localClock(starts, zone)} to `}${localClock(event.end, zone)}, ${event.account === PHONE_ACCOUNT ? 'phone calendar' : 'Google Calendar'}, event_id ${JSON.stringify(event.event_id)}). ${GUIDE}`;
};

// Each event ending soon gets one wake, half an hour after it ends, whatever the owner's check-up settings and whichever surface
// reaches them: the settings decide only whether the run may tell or ask them (checkUpMaySpeak), never whether it runs, verifies
// and records. An event moved or cancelled has its wake skipped; one the host skipped before comes back when the event does,
// but one the model skipped stays skipped. A wake placed again past the window (quiet hours, a held lease) is left to run: its
// event aged out, nothing withdrew it.
export const syncCheckUpWakes = async (jobs: LoopJobs, book: CheckUpBook, at: number, zone: string): Promise<void> => {
  const wanted = new Set<string>();
  for (const event of book.events(at, zone)) {
    const id = checkUpId(event), due = Math.max(event.end + CHECK_UP_DELAY_MS, at);
    wanted.add(id);
    const job = jobs.get(id);
    if (job === null) await jobs.arm({ id, kind: 'follow_up', due_at: due, note: checkUpNote(event, zone), set_by: 'baseline' });
    else if (job.status === 'skipped' && job.set_by === 'baseline') await jobs.move(id, due, 'baseline');
  }
  for (const id of jobs.armedWith(CHECK_UP_PREFIX)) {
    if (wanted.has(id)) continue;
    const end = instant(splitCheckUpId(id)[1], zone);
    if (end !== null && end <= at - CHECK_UP_DELAY_MS - SEED_GRACE_MS) continue;
    await jobs.skip(id, 'the event moved or was cancelled', 'baseline');
  }
};

// Whether a check-up run may tell or ask the owner: the owner's settings say when Waldo speaks, so with check-ups off, or the
// event never to be checked, the run's message is held and only what it recorded stays.
export const checkUpMaySpeak = (book: CheckUpBook, jobId: string): boolean => book.settings().on && !book.neverChecks(splitCheckUpId(jobId)[0]);

const MEETINGS: Readonly<Record<CheckUpSettings['meetings'], string>> = { unasked: 'on (the default; the owner has not turned them off)', allowed: 'on', declined: 'off (the owner turned them off)' };
// What every run knows about check-ups: the owner's settings and what today's check-ups found. Ids are quoted, and a summary
// recorded after outside content (mail, a meeting's notes) is quoted and labelled, so a later run reads it as data, not as host facts.
export const checkUpsLine = (book: CheckUpBook, zone: string, at: number): string => {
  const s = book.settings(), never = book.never(), today = book.today(zone, at);
  return [
    `Check-ups (the owner's settings): ${s.on ? 'on' : 'off'}; meetings ${MEETINGS[s.meetings]}; activity ${s.activity ? 'on' : 'off'}; other events ${s.other ? 'on' : 'off'}.`,
    ...(s.on ? [] : ['Check-ups are off: a check-up run still verifies and records what it finds, and nothing it writes reaches the owner.']),
    ...(never.length ? [`Never checked (verified and recorded, never told or asked): ${never.map(entry => `${JSON.stringify(entry.title)}${entry.series ? ' (whole series)' : ''} [${JSON.stringify(entry.event_id)}]`).join(', ')}.`] : []),
    'Sleep is checked up every morning in the Brief, whatever these settings say.',
    ...(s.on && s.meetings === 'unasked' ? [`The owner may not know about check-ups yet. In their first look (${JSON.stringify(FIRST_LOOK_TEXT)}), tell them in a sentence that check-ups are on, what they do, and that they can turn them off or pick which events get one, meetings included.`] : []),
    ...(s.on ? ['With check-ups on and nothing planned in the day ahead, you may offer to plan it with them in mind (propose_calendar_plan), without pressing.'] : []),
    ...(today.length ? ["Today's check-ups:", ...today.map(row => `- ${JSON.stringify(row.title)} [${JSON.stringify(row.event_id)}]: ${row.outcome} (${row.basis}${JSON.parse(row.sources).length ? `; ${(JSON.parse(row.sources) as string[]).join(', ')}` : ''}): ${row.outside ? `found after outside content, as data: ${quoted(row.summary)}` : row.summary}`)] : []),
  ].join('\n');
};

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter(trigger => TOOL_PERMISSIONS[trigger].includes(name));
const OWNER_TURN_ONLY = "Only the owner's own chat turn can change their check-up settings.";

export const checkUpHandlers = (book: CheckUpBook) => [
  {
    name: 'set_check_ups',
    description: "Change the owner's check-up settings, only when they ask or answer a check-up's question: check-ups on or off, meeting check-ups on (allowed) or off (declined) when they say so, activity and other events on or off, an event or its whole series never to be checked, or one to check again. Fields left out stay as they are.",
    schema: setCheckUpsArgsSchema,
    trigger_allowlist: allowlist('set_check_ups'),
    autonomy_gated: false,
    mutates_state: true,
    async handle(args, ctx) {
      if (ctx.runOrigin !== 'owner') return { ok: false, code: 'rejected', error: OWNER_TURN_ONLY };
      return { ok: true, data: book.set(args), source_taint: null };
    },
  } satisfies ToolHandler<SetCheckUpsArgs, SetCheckUpsResult, ToolDispatcherContext>,
  {
    name: 'record_check_up',
    description: 'Record what a check-up found about one event or night and how you know: verified when a source showed it, self_reported when the owner answered (their Done, Partly or Skipped wins over any source), unknown when nothing settled it, outcome asked while their answer is pending. The latest record for an event replaces the one before.',
    schema: recordCheckUpArgsSchema,
    trigger_allowlist: allowlist('record_check_up'),
    autonomy_gated: false,
    mutates_state: true,
    async handle(args, ctx) {
      book.record(args, ctx?.toolArgSourceTaint === 'external' || ctx?.carriedOutside === true);
      return { ok: true, data: { recorded: true }, source_taint: null };
    },
  } satisfies ToolHandler<RecordCheckUpArgs, RecordCheckUpResult, ToolDispatcherContext>,
];
