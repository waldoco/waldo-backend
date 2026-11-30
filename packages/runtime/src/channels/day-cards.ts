import { appWhy, storedWhy } from '../tools/why-trail';
import { whyCarries } from './approvals';
import type { AppWhyV1 } from '../../../contracts/src/app/why';
import { DAY_CARDS, type CardId, type DayCard } from '../prompt/day-cards';
import { calendarPromptProjection, type CalendarItem, type GoogleClient } from '../connectors/google';
import { type Scheduler } from '../scheduler/multiplexer';
import { DEFAULT_BASELINE, ownerBaselineTime, type BaselineTimes, type LoopJobs } from '../tasks/loop-jobs';
import { localIso, localToEpoch } from './reminders';
import { localDayWindow } from '../health/scores/time';
import { APP_CARD_EXCERPT_MAX_V1, APP_SCHEDULE_RECEIPTS_V1, appScheduleTimeReceiptV1, type AppScheduleTimeTodayV1, type APP_SCHEDULE_TIME_IDS_V1 } from '../../../contracts/src/app/controls';


type Sql = Pick<SqlStorage, 'exec'>;
export type CardPlan = Readonly<{ card: CardId; time: string | null; reason: string }>;
export type CardState = 'pending' | 'held' | 'waiting_on_model' | 'sent' | 'skipped';


export const isClock = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

export const cardFor = (id: string): DayCard | null => DAY_CARDS.find((card) => card.id === id) ?? null;

export const dayPlanBook = (sql: Sql) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS day_plan (
    day TEXT NOT NULL, card TEXT NOT NULL, time TEXT, reason TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, card))`);
  sql.exec('CREATE TABLE IF NOT EXISTS card_pins (card TEXT PRIMARY KEY, time TEXT NOT NULL)');
  // Whether a finished card went out or was skipped. Cards finished before the column existed have none.
  const columns = new Set(sql.exec<{ name: string }>('PRAGMA table_info(day_plan)').toArray().map(column => column.name));
  if (!columns.has('outcome')) sql.exec('ALTER TABLE day_plan ADD COLUMN outcome TEXT');
  // The Main chat row the card was last delivered to, and when: ids and times only, so the day's history reads the words
  // from the chat as it is now, and a forgotten or deleted row takes them with it.
  if (!columns.has('delivered_message_id')) sql.exec('ALTER TABLE day_plan ADD COLUMN delivered_message_id TEXT');
  if (!columns.has('delivered_at')) sql.exec('ALTER TABLE day_plan ADD COLUMN delivered_at INTEGER');
  // Revisions of a delivered card, when the owner's day changed after it: how many reached the owner, the latest one's time and
  // outbox record, and the Main chat row a revision became when that was the app, with that revision's record. The original
  // delivery stays as it was.
  if (!columns.has('revision')) sql.exec('ALTER TABLE day_plan ADD COLUMN revision INTEGER');
  if (!columns.has('revised_at')) sql.exec('ALTER TABLE day_plan ADD COLUMN revised_at INTEGER');
  if (!columns.has('revised_message_id')) sql.exec('ALTER TABLE day_plan ADD COLUMN revised_message_id TEXT');
  if (!columns.has('revised_record')) sql.exec('ALTER TABLE day_plan ADD COLUMN revised_record TEXT');
  if (!columns.has('revised_row_record')) sql.exec('ALTER TABLE day_plan ADD COLUMN revised_row_record TEXT');
  // The steps behind the changes the card's writing proposed ("Why this changed"), gone with the row.
  if (!columns.has('why_json')) sql.exec('ALTER TABLE day_plan ADD COLUMN why_json TEXT');
  return {
    pins(): Readonly<Record<string, string>> {
      return Object.fromEntries(sql.exec<{ card: string; time: string }>('SELECT card, time FROM card_pins').toArray().map((row) => [row.card, row.time]));
    },
    pin(card: CardId, time: string | null): void {
      if (time === null) sql.exec('DELETE FROM card_pins WHERE card = ?', card);
      else sql.exec('INSERT INTO card_pins (card, time) VALUES (?, ?) ON CONFLICT (card) DO UPDATE SET time = excluded.time', card, time);
    },
    read(day: string): readonly Readonly<{ card: CardId; time: string | null; reason: string; sent: boolean; state?: CardState }>[] {
      return sql.exec<{ card: CardId; time: string | null; reason: string; sent: number; outcome: 'sent' | 'skipped' | null }>(
        'SELECT card, time, reason, sent, outcome FROM day_plan WHERE day = ? ORDER BY card', day,
      ).toArray().map(({ outcome, ...row }) => {
        const state = row.sent === 1 ? outcome ?? undefined : row.sent === 2 ? 'held' : row.sent === 3 ? 'waiting_on_model' : 'pending';
        return { ...row, sent: row.sent === 1, ...(state ? { state } : {}) };
      });
    },
    // A card's delivery to the app, on the card's own day. It may come before the card is recorded sent, and a Try again's
    // delivery replaces the earlier one.
    delivered(day: string, card: CardId, messageId: string, at: number): void {
      sql.exec(
        `INSERT INTO day_plan (day, card, time, reason, delivered_message_id, delivered_at) VALUES (?, ?, NULL, 'sent', ?, ?)
         ON CONFLICT (day, card) DO UPDATE SET delivered_message_id = excluded.delivered_message_id, delivered_at = excluded.delivered_at`,
        day, card, messageId, at,
      );
    },
    deliveries(day: string): ReadonlyMap<string, CardDelivery> {
      return new Map(sql.exec<{ card: string; message_id: string; delivered_at: number }>(
        'SELECT card, delivered_message_id AS message_id, delivered_at FROM day_plan WHERE day = ? AND delivered_message_id IS NOT NULL', day,
      ).toArray().map(({ card, ...delivery }) => [card, delivery]));
    },
    // The owner's day for unasked messages, from the Brief to the Close: each at the time it went out, else its planned or
    // pinned time, else its default. With day cards off the pinned or default times still bound the day.
    window(day: string, timezone: string): Readonly<{ opens: number; closes: number }> {
      const rows = this.read(day), went = this.deliveries(day), pins = this.pins();
      const at = (card: CardId) => went.get(card)?.delivered_at
        ?? localToEpoch(`${day}T${rows.find(row => row.card === card)?.time ?? pins[card] ?? cardFor(card)!.defaultTime}`, timezone);
      return { opens: at('card:brief'), closes: at('card:close') };
    },
    // Whether the card reached the owner today, on any surface, so a change can revise it.
    reached(day: string, card: string): boolean {
      return this.read(day).some(row => row.card === card && row.sent && row.state !== 'skipped');
    },
    // A written card's steps, or null when its writing proposed nothing; a Try again's writing replaces them.
    why(day: string, card: CardId, json: string | null): void {
      if (json === null) sql.exec('UPDATE day_plan SET why_json = NULL WHERE day = ? AND card = ?', day, card);
      else sql.exec(`INSERT INTO day_plan (day, card, time, reason, why_json) VALUES (?, ?, NULL, 'sent', ?)
        ON CONFLICT (day, card) DO UPDATE SET why_json = excluded.why_json`, day, card, json);
    },
    whys(day: string): ReadonlyMap<string, string> {
      return new Map(sql.exec<{ card: string; why_json: string }>('SELECT card, why_json FROM day_plan WHERE day = ? AND why_json IS NOT NULL', day).toArray().map(row => [row.card, row.why_json]));
    },
    // Owner forget: a day card's steps that name the forgotten text are cleared. Answers how many still name it.
    forgetWhy(texts: readonly string[]): number {
      const topics = [...new Set(texts.map(text => text.trim()).filter(Boolean))];
      if (!topics.length) return 0;
      const carrying = () => sql.exec<{ day: string; card: string; why_json: string }>('SELECT day, card, why_json FROM day_plan WHERE why_json IS NOT NULL').toArray().filter(row => whyCarries(row.why_json, topics));
      for (const row of carrying()) sql.exec('UPDATE day_plan SET why_json = NULL WHERE day = ? AND card = ?', row.day, row.card);
      return carrying().length;
    },
    revisedRow(day: string, card: CardId, messageId: string, record: string): void {
      sql.exec('UPDATE day_plan SET revised_message_id = ?, revised_row_record = ? WHERE day = ? AND card = ?', messageId, record, day, card);
    },
    // Counted once per outbox record: a settle the outbox repeats after a restart does not count it again.
    revised(day: string, card: CardId, at: number, record: string): void {
      sql.exec(`UPDATE day_plan SET revision = COALESCE(revision, 0) + 1, revised_at = ?, revised_record = ?
        WHERE day = ? AND card = ? AND revised_record IS NOT ?`, at, record, day, card, record);
    },
    // message_id: the newest revision's Main chat row, or null when it reached the owner outside the app.
    revisions(day: string): ReadonlyMap<string, Readonly<{ revision: number; revised_at: number; message_id: string | null }>> {
      return new Map(sql.exec<{ card: string; revision: number; revised_at: number; message_id: string | null }>(
        `SELECT card, revision, revised_at, CASE WHEN revised_row_record = revised_record THEN revised_message_id END AS message_id
         FROM day_plan WHERE day = ? AND revision IS NOT NULL AND revised_at IS NOT NULL`, day,
      ).toArray().map(({ card, ...revision }) => [card, revision]));
    },
    pending(day: string): readonly DayCard[] {
      const sent = new Set(this.read(day).filter((row) => row.sent).map((row) => row.card));
      return DAY_CARDS.filter((card) => !sent.has(card.id));
    },
    save(day: string, plan: CardPlan): void {
      sql.exec(
        `INSERT INTO day_plan (day, card, time, reason) VALUES (?, ?, ?, ?)
         ON CONFLICT (day, card) DO UPDATE SET time = excluded.time, reason = excluded.reason WHERE sent = 0`,
        day, plan.card, plan.time, plan.reason,
      );
    },
    sent(day: string, card: CardId): void {
      sql.exec(
        `INSERT INTO day_plan (day, card, time, reason, sent, outcome) VALUES (?, ?, NULL, 'sent', 1, 'sent')
         ON CONFLICT (day, card) DO UPDATE SET sent = 1, outcome = 'sent'`,
        day, card,
      );
    },
    // A card that came due and sent nothing finishes for the day as skipped. A card that already finished keeps what it
    // recorded, so a send is never turned into a skip and an unknown outcome is never turned into one.
    skipped(day: string, card: CardId, reason?: string): void {
      sql.exec(
        `INSERT INTO day_plan (day, card, time, reason, sent, outcome) VALUES (?, ?, NULL, ?, 1, 'skipped')
         ON CONFLICT (day, card) DO UPDATE SET sent = 1, outcome = CASE WHEN day_plan.sent = 1 THEN day_plan.outcome ELSE 'skipped' END,
           reason = CASE WHEN day_plan.sent = 1 OR ? IS NULL THEN day_plan.reason ELSE ? END`,
        day, card, reason ?? 'skipped', reason ?? null, reason ?? null,
      );
    },
    // No model could write the card: it stays unsent (sent=3) and its schedule row probes again, until the model is back or
    // the card is too late to send.
    waitingOnModel(day: string, card: CardId): void {
      sql.exec(
        `INSERT INTO day_plan (day, card, time, reason, sent) VALUES (?, ?, NULL, 'waiting on model', 3)
         ON CONFLICT (day, card) DO UPDATE SET sent = 3 WHERE sent <> 1`,
        day, card,
      );
    },
    waitingForModel(day: string): readonly CardId[] {
      return sql.exec<{ card: CardId }>('SELECT card FROM day_plan WHERE day = ? AND sent = 3 ORDER BY card', day).toArray().map((row) => row.card);
    },
    // Quiet-hours hold (H1b): sent=2 records "held", never "sent" - a held card stays truthfully
    // unsent until the heartbeat's release re-arms it and the real send marks sent=1. The
    // WHERE sent = 0 guard keeps a card that already genuinely sent from regressing to held.
    held(day: string, card: CardId): void {
      sql.exec(
        `INSERT INTO day_plan (day, card, time, reason, sent) VALUES (?, ?, NULL, 'held: quiet hours', 2)
         ON CONFLICT (day, card) DO UPDATE SET sent = 2 WHERE sent IN (0, 3)`,
        day, card,
      );
    },
    // A card written and waiting for its surface (WhatsApp outside its window) is no longer held for quiet hours: it stays unsent
    // until it is delivered, and the heartbeat's release does not fire it again.
    waiting(day: string, card: CardId): void {
      sql.exec('UPDATE day_plan SET sent = 0 WHERE day = ? AND card = ? AND sent IN (2, 3)', day, card);
    },
    heldToday: (day: string): readonly CardId[] => heldCardsOn(sql, day),
  };
};
export type DayPlanBook = ReturnType<typeof dayPlanBook>;
// The cards held on `day` for quiet hours, read only.
export const heldCardsOn = (sql: Sql, day: string): readonly CardId[] =>
  sql.exec<{ card: CardId }>('SELECT card FROM day_plan WHERE day = ? AND sent = 2 ORDER BY card', day).toArray().map((row) => row.card);

export const defaultPlan = (cards: readonly DayCard[]): readonly CardPlan[] =>
  cards.map((card) => ({ card: card.id, time: card.defaultTime, reason: 'default time' }));


export const applyDayPlan = async (
  scheduler: Scheduler, book: DayPlanBook, timezone: string, now: number, plan: readonly CardPlan[], respectPins = true, enabled = true,
): Promise<readonly CardPlan[]> => {
  if (!enabled) { for (const planned of plan) await scheduler.cancelReadable(planned.card); return []; }
  const pins = respectPins ? book.pins() : {};
  const day = localIso(now, timezone).slice(0, 10);
  const pending = new Set(book.pending(day).map((card) => card.id));
  const applied: CardPlan[] = [];
  for (const planned of plan) {
    const pinned = pins[planned.card];
    const entry: CardPlan = pinned ? { card: planned.card, time: pinned, reason: 'pinned by you' } : planned;
    if (!pending.has(entry.card)) continue;
    // A card row this Worker cannot read is left for the Worker that wrote it, and nothing is planned that no row backs.
    if (scheduler.lookup(entry.card).state === 'unreadable') continue;
    book.save(day, entry);
    const at = entry.time === null ? null : localToEpoch(`${day}T${entry.time}`, timezone);
    if (at === null || at <= now) await scheduler.cancel(entry.card);
    else await scheduler.schedule({ id: entry.card, kind: 'brief', payloadRefs: { id: entry.card }, occurrenceAt: at, dueAt: at, recurrence: null });
    applied.push(entry);
  }
  return applied;
};



// The owner's time for the Brief or the Close: every day (pin, which every plan of the day keeps) or today only. Today's card
// moves to it at once when it is still to come. A time already past sends today's card now, but only when it was still due
// later today, so the change never drops it; a card already sent, being made, held, waiting or paused is left as it is.
export type CardTimeToday = AppScheduleTimeTodayV1 | 'unreadable';

// ONE_LOOP: the owner's card times are the loop's baseline. A pinned time (card_pins) is the slot's every-day time; the rest
// keep the loop's defaults.
const minuteOf = (time: string | undefined): number | null => time !== undefined && isClock(time) ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) : null;
export const pinnedBaseline = (pins: Readonly<Record<string, string>>): BaselineTimes =>
  Object.fromEntries(DAY_CARDS.map(card => [card.slot, minuteOf(pins[card.id]) ?? DEFAULT_BASELINE[card.slot]])) as BaselineTimes;
// The owner's day turns as their controls show them: each one's every-day time, pinned or the loop's default.
export const cardTimesView = (pins: Readonly<Record<string, string>>) => DAY_CARDS.map(card => ({
  id: card.id, name: card.name, defaultTime: card.defaultTime, time: pins[card.id] ?? card.defaultTime,
  reason: pins[card.id] ? 'pinned by you' : 'default time', sent: false, pin: pins[card.id] ?? null }));
// The owner's Brief, Check-in or Close time under ONE_LOOP: pinned for every day, or for today only, on the loop's own rows.
// armable is false while an app owner's zone is unconfirmed: the loop's rows wait for it.
export const loopCardTime = async (deps: Readonly<{ jobs: LoopJobs; book: DayPlanBook; timezone: string; now: number; armable?: boolean; quiet: (at: number) => boolean }>,
  id: CardId, time: string, every: boolean): Promise<CardTimeToday> => {
  if (every && deps.book.pins()[id] === time) return 'unchanged';
  if (every) deps.book.pin(id, time);
  if (deps.armable === false) return 'zone';
  const today = await ownerBaselineTime(deps.jobs, cardFor(id)!.slot, minuteOf(time)!, deps.now, deps.timezone, every);
  return today === 'planned' && deps.quiet(localToEpoch(`${localIso(deps.now, deps.timezone).slice(0, 10)}T${time}`, deps.timezone)) ? 'quiet' : today;
};

// The owner's every-day Brief or Close time from the app, the console or chat, with the fixed receipt that says what changed.
// wake: the wake moves the Brief earlier (WAKE_BRIEF on the old path), so the time is the latest it comes.
export const ownerCardTime = async (set: (id: CardId, time: string, every: boolean) => Promise<CardTimeToday>, card: (typeof APP_SCHEDULE_TIME_IDS_V1)[number], time: string, wake: boolean) => {
  const today = await set(card, time, true);
  return today === 'unreadable' ? APP_SCHEDULE_RECEIPTS_V1.unavailable : appScheduleTimeReceiptV1({ card, time, today, noLaterThan: card === 'card:brief' && wake });
};

// One re-plan waits at a time: requests while it waits share it, and a request while it runs queues one more, so the last
// change is always planned on and a burst costs at most two model calls.
export const coalesced = <A,>(enqueue: (job: () => Promise<void>) => void, work: (arg: A) => Promise<void>) => {
  let queued = false;
  return (arg: A): void => {
    if (queued) return;
    queued = true;
    enqueue(() => { queued = false; return work(arg); });
  };
};


// The owner's local day, whole on a 23- or 25-hour day around a clock change.
export const dayWindow = (now: number, timezone: string): Readonly<{ from: number; to: number }> => {
  const day = localDayWindow(localIso(now, timezone).slice(0, 10), timezone);
  return { from: day.start, to: day.end };
};









export type CardViewState = Exclude<CardState, 'waiting_on_model'> | 'generating' | 'failed' | 'paused';




const eventLine = (event: CalendarItem, timezone: string) =>
  JSON.stringify({ ...calendarPromptProjection(event), start: event.all_day ? event.start : localIso(Date.parse(event.start), timezone), end: event.all_day ? event.end : localIso(Date.parse(event.end), timezone) });

// An event is the owner's own text only when they organized it and it names no one else: an invite's title and description,
// and a guest's display name, are written by other people. An event whose organizer is unknown counts as someone else's. So
// does one with a description or attachments (an event saved from a page or a mail carries that page's words in them), and one
// Waldo made (a card raised over mail can title it from the mail).
const ownersOwn = (event: CalendarItem): boolean => event.owner_status === 'organizer' && !event.attendee_names?.length && !event.attendees
  && !event.description && !event.attachments?.length && event.waldo_made !== true;

// The card's calendar, and whether any of it was written by someone other than the owner.
const calendarRead = async (
  window: Readonly<{ from: number; to: number }>, timezone: string, google: GoogleClient | null, connectable: boolean, max = 25,
): Promise<Readonly<{ text: string; outside: boolean }>> => {
  if (!google) return { text: connectable ? 'Google is not connected, so there are no events to show. The owner can ask you to connect it; do not write a link.' : 'Google Calendar is not set up.', outside: false };
  try {
    const events = await google.events(new Date(window.from).toISOString(), new Date(window.to).toISOString(), max, false);
    return { text: events.length ? events.map((event) => eventLine(event, timezone)).join('\n') : 'No events.', outside: !events.every(ownersOwn) };
  } catch (error) {
    return { text: `Calendar could not be read right now (${error instanceof Error ? error.message : String(error)}). Say so briefly; do not guess the schedule.`, outside: false };
  }
};

export const readCalendar = async (...args: Parameters<typeof calendarRead>): Promise<string> => (await calendarRead(...args)).text;







// The Main chat row each card was delivered to is kept on its day_plan row. A build before that kept today's in one KV
// entry, which is still read for its own day, so the day it deploys keeps the cards delivered before it.
const LEGACY_CARD_DELIVERY_KEY = 'day_card_delivery_v1';
type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;
type CardDelivery = Readonly<{ message_id: string; delivered_at: number }>;
type LegacyCardDeliveries = Readonly<{ day: string; cards: Readonly<Record<string, CardDelivery>> }>;
export type CardLatest = CardDelivery & Readonly<{ excerpt: string }>;

// The app's "Why this changed" for each of a day's cards that has one.
export const dayCardsWhy = (book: DayPlanBook, day: string): ReadonlyMap<string, AppWhyV1> => new Map([...book.whys(day)].flatMap(([card, json]) => {
  const why = appWhy(storedWhy(json));
  return why ? [[card, why] as const] : [];
}));

export const cardDeliveries = (book: DayPlanBook, kv: Kv, day: string): ReadonlyMap<string, CardDelivery> => {
  const legacy = kv.get<LegacyCardDeliveries>(LEGACY_CARD_DELIVERY_KEY);
  return new Map([...(legacy?.day === day ? Object.entries(legacy.cards) : []), ...book.deliveries(day)]);
};

// The card's latest delivery as the app shows it: a prefix of the row's text, never splitting a surrogate pair. A row
// that is gone or shows no text gives null.
export const latestDelivery = (delivery: CardDelivery | undefined, shown: string | undefined): CardLatest | null => {
  if (!delivery || !shown?.trim()) return null;
  const max = APP_CARD_EXCERPT_MAX_V1, cut = shown.length > max && /[\uD800-\uDBFF]/.test(shown[max - 1]!) ? max - 1 : max;
  return { message_id: delivery.message_id, delivered_at: delivery.delivered_at, excerpt: shown.slice(0, cut) };
};

