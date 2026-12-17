import type { InboxFact } from '../tasks/loop-ports';
import type { ToldEntry } from '../tasks/loop-ports';
import { localDay, zonedMinute, type DueLoop, type LoopJob } from '../tasks/loop-jobs';

// What every run sees, and nothing chosen for it. The fixed base (instructions, catalogue) is cached and never
// carries per-owner text; everything below is the run's own message, after the cache marker:
//   standing files: goals, Waldo's notes and the life-model summary, the told-today record, the time and zone, facts such
//   as night and the owner's quiet hours;
//   every new inbox fact since the last run, in order, unfiltered (a long backlog is paged and says so, never dropped);
//   what's ahead: the rest of today and the coming days as pointers to their reads;
//   an inventory of what exists and the tool that reads it.
// No relevance score, no health-tool window, no per-path "what changed" text: the model fetches what it needs.

export type InventoryLine = Readonly<{ what: string; count: number | null; read_with: string }>;
export type RunContextInput = Readonly<{
  now: number; zone: string; localNow: string;
  why: string;
  goals: string; notes: string; lifeSummary: string;
  // MEMORY_FILES: the memory files section (memory/memory-files-context). Given, it stands first and replaces "Your notes"
  // (notes.md holds them); '' when the host already put the files in the cached system text. Absent, the text is as before.
  files?: string;
  told: readonly ToldEntry[];
  facts: readonly InboxFact[];
  // Where the shown page ended when more facts wait; null when this run shows every new fact.
  nextCursor: string | null;
  timers: readonly LoopJob[];
  standingFacts: readonly string[];
  inventory: readonly InventoryLine[];
  // What's ahead: pointers to the rest of today and the coming days (whatsAhead), each with the read that shows it.
  ahead?: readonly string[];
}>;

const time = (at: number, zone: string) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

// An instant as the owner's wall clock with its offset, e.g. 2026-12-02T23:59:59+05:30: the date_range the calendar reads take.
const wallStamp = (at: number, zone: string) => {
  const part = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset' })
    .formatToParts(at).map(({ type, value }) => [type, value]));
  return `${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}:${part.second}${part.timeZoneName === 'GMT' ? '+00:00' : part.timeZoneName!.slice(3)}`;
};
const AHEAD_DAYS = 7;
const CALENDAR_READS = [['query_calendar', 'the connected accounts'], ['query_phone_calendar', "the phone's own calendars"]] as const;

// The rest of today and the next days, as pointers: the calendar ranges to read (only with a calendar read this run has) and
// how many open loops fall due, never their titles (they are listed, quoted as they should be, under "Open loops Waldo is on").
// Nothing here is fetched; the run reads what its job needs.
export const whatsAhead = (input: Readonly<{ now: number; zone: string; inventory: readonly InventoryLine[]; loops?: readonly DueLoop[]; extra?: readonly string[] }>): readonly string[] => {
  const { now, zone } = input;
  const today = localDay(now, zone);
  const dayAfter = (day: string) => localDay(zonedMinute(day, 36 * 60, zone), zone);
  let last = today;
  for (let n = 0; n < AHEAD_DAYS; n += 1) last = dayAfter(last);
  const tomorrow = dayAfter(today);
  const endOf = (day: string) => wallStamp(zonedMinute(dayAfter(day), 0, zone) - 1_000, zone);
  const range = (from: string, to: string) => `{"from":"${from}","to":"${to}"}`;
  const reads = CALENDAR_READS.filter(([tool]) => input.inventory.some(line => new RegExp(`\\b${tool}\\b`).test(line.read_with)));
  const calendar = reads.length
    ? `Calendar: ${reads.map(([tool, what]) => `${tool} (${what})`).join(' and ')}, with date_range ${range(wallStamp(now, zone), endOf(today))} for the rest of today and ${range(wallStamp(zonedMinute(tomorrow, 0, zone), zone), endOf(last))} for the next ${AHEAD_DAYS} days.`
    : '';
  const localNow = wallStamp(now, zone).slice(0, 16);
  const dated = (input.loops ?? []).flatMap(loop => loop.due === null ? [] : [loop.due]);
  const past = dated.filter(due => (due.length === 10 ? due < today : due < localNow));
  const coming = dated.filter(due => !past.includes(due) && due.slice(0, 10) <= last).sort();
  const loops = coming.length || past.length
    ? `Open loops: ${coming.length} due by ${last}${coming.length ? `, the first ${coming[0]!.replace('T', ' ')}` : ''}${past.length ? `; ${past.length} already past due` : ''}. Each is listed with its due under "Open loops Waldo is on"; list_loops pages the whole ledger.`
    : '';
  return [calendar, loops, ...(input.extra ?? [])].filter(Boolean);
};

export const OUTCOME_INSTRUCTION = [
  'Long work (research, reading many mails, drafting) can go to start_task, so this run need not wait for it; say what you started. A finished task arrives as a fact on a later run.',
  'End the run with end_run; nothing you write outside it is sent. send (message: what the owner hears now) or ask_owner (message: the one question only they can answer);',
  'follow_up with until ("YYYY-MM-DDTHH:MM", local time) to run again then and decide what to say, or without until when you changed things and have nothing to add; nothing_to_send to say nothing. The reason is for the record.',
  'timers: [{"op":"add","at":"YYYY-MM-DDTHH:MM","note":"..."},{"op":"move","id":"...","at":"..."},{"op":"skip","id":"...","reason":"..."}] set follow-ups or move or skip the Brief, Check-in or Close.',
  '{"op":"rhythm","day_minutes":120,"night_minutes":360,"reason":"..."} in timers sets your heartbeat: minutes between your own looks in during the owner\'s day (Brief to Close) and outside it. Every run moves the next beat out by it; move or skip a beat: row like any timer.',
  '{"op":"facts_spacing","minutes":15,"reason":"..."} in timers sets how long new facts wait after a run starts before the next run reads them together (the current value is with the standing facts): widen it on a day of steady mail, set 0 while you wait on a reply so the next fact wakes you. The first fact after a quiet spell wakes you within minutes, and anything the owner does wakes you at once.',
  '{"op":"mail_wait","labels":["CATEGORY_PROMOTIONS"],"senders":["news@example.com","@example.org"],"owner_mail_actions":false,"reason":"..."} in timers names the mail that waits for your next run instead of waking one: mail you have learned the owner never needs at once, such as offers and newsletters (Gmail\'s Promotions, Social and Forums tabs). CATEGORY_UPDATES also carries bank alerts, sign-in codes and travel changes, so name senders there rather than the whole label. Each set replaces the last; empty lists wake on every mail again. A label never holds back mail from the owner\'s people. A held mail is still read in full at your next run, and your heartbeat sets how soon that is.',
  '{"op":"effort","level":"medium","reason":"..."} in timers sets how much thought the runs you start take: low, medium or high (the current one is with the standing facts); an add timer may carry its own "effort" for the one run it starts. Each change re-reads the conversation once without the cache.',
  'safety: "self_harm" or "medical_emergency" on a message when the owner may act on thoughts of harming themselves or may be in a medical emergency; delivery adds the emergency number for their country under your words.',
].join('\n');

// What exists and the tool that reads each: the section every run carries, a Waldo-started run in its own message and the
// owner's own turn on theirs. Empty when nothing is listed.
export const inventoryText = (lines: readonly InventoryLine[]): string =>
  lines.length ? `What exists:\n${lines.map(line => `- ${line.what}${line.count === null ? '' : ` (${line.count})`}: ${line.read_with}`).join('\n')}` : '';

// One new fact as every run reads it, a Waldo-started run and the owner's own turn alike.
export const factLine = (fact: InboxFact, zone: string): string =>
  `- ${time(fact.at, zone)} [${fact.kind} · ${fact.source}${fact.external ? ' · outside sender' : ''}] ${fact.summary}${fact.read_with ? ` (read with ${fact.read_with}, ref ${fact.id})` : ''}${fact.shown_at === undefined ? '' : ` (shown in the owner's turn at ${time(fact.shown_at, zone)})`}`;

// The run's own moment: the time and why it runs, standing facts, what was told today, new facts, timers, what's ahead and what
// exists. It changes every run and follows the history.
export const runMomentText = (input: RunContextInput): string => {
  // Every message and action stays on the page, with the newest "chose not to" note; the earlier notes are one line naming
  // the read that returns them with their reasons, so a day of quiet runs does not re-send each one on every run.
  const declined = input.told.filter(entry => entry.declined);
  const earlier = new Set(declined.slice(0, -1));
  const shown = input.told.filter(entry => !earlier.has(entry));
  const told = input.told.length
    ? [...shown.map(entry => `- ${time(entry.at, input.zone)} ${entry.kind} on ${entry.surface}: ${entry.words}`),
      ...(earlier.size ? [`- ${earlier.size} earlier "chose not to" notes today (${time(declined[0]!.at, input.zone)} to ${time(declined.at(-2)!.at, input.zone)}) are not shown: told_today reads them, with their reasons`] : [])].join('\n')
    : '- nothing yet today';
  const facts = input.facts.length
    ? input.facts.map(fact => factLine(fact, input.zone)).join('\n')
    : '- nothing new since the last run';
  const timers = input.timers.length
    ? input.timers.map(job => `- ${job.id} at ${job.due_at === null ? "unset" : time(job.due_at, input.zone)} (${job.set_by}): ${job.note}`).join('\n')
    : '- none';
  return [
    input.files ?? '',
    `Now: ${input.localNow} (${input.zone}). This run: ${input.why}`,
    input.standingFacts.length ? `Facts:\n${input.standingFacts.map(line => `- ${line}`).join('\n')}` : '',
    `Told today (check each against the time now: a moment that has passed is closed, never raised again as still ahead; say what changed instead):\n${told}`,
    `New since the last run:\n${facts}${input.nextCursor !== null ? `\n- (more facts wait: call whats_new_since with cursor ${input.nextCursor} to read them now; any you leave come back on the next run)` : ''}`,
    `Timers:\n${timers}`,
    input.ahead?.length ? `What's ahead (the rest of today and the next ${AHEAD_DAYS} days; nothing here is read yet):\n${input.ahead.map(line => `- ${line}`).join('\n')}` : '',
    inventoryText(input.inventory),
  ].filter(Boolean).join('\n\n');
};

// What changes rarely from one run to the next: goals, Waldo's notes where no memory files carry them, the life model summary
// and how a run ends. A run carries it at the end of its system prompt, ahead of the history, so it is read back from the
// cache while it holds still; the moment (runMomentText) follows the history.
export const runStandingText = (input: Pick<RunContextInput, 'goals' | 'notes' | 'lifeSummary' | 'files'>): string => [
  `Goals:\n${input.goals || '- none set'}`,
  input.files === undefined ? `Your notes:\n${input.notes || '- none'}` : '',
  input.lifeSummary,
  OUTCOME_INSTRUCTION,
].filter(Boolean).join('\n\n');

// Everything a run carries: its standing sections and its moment.
export const runContextText = (input: RunContextInput): string => `${runStandingText(input)}\n\n${runMomentText(input)}`;
