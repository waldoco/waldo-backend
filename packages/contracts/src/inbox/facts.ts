import { z } from 'zod';
import { appFindingCategoryV1Schema } from '../app/onboarding';
import { PHONE_PULL_TOPICS } from '../app/sync';

// An inbox fact says that something happened, never what to do about it. Code writes facts; the model judges them.
// Facts are pointers: a mail fact holds the sender, subject and first lines, the body is read by tool. A health fact says
// that readings landed and never carries a number. Every fact is stored once per dedupe key, which comes from the
// provider (Gmail message id, Calendar event id and etag, the app's own event id), so a redelivered webhook or queue
// message is a duplicate, not a second fact.
export const INBOX_FACT_KINDS = ['mail', 'calendar', 'health_landed', 'health_changed', 'device', 'app_open', 'contact', 'location', 'weather', 'timer', 'onboarding', 'mail_state', 'reaction', 'task', 'announcement', 'approved_call', 'finding', 'approval', 'connection_added', 'chat'] as const;
export type InboxFactKind = (typeof INBOX_FACT_KINDS)[number];

const text = (max: number) => z.string().max(max);
const id = z.string().min(1).max(256).regex(/^[^\0\r\n]+$/);
const instant = z.number().int().nonnegative();

// Mail to the owner's Waldo address (label WALDO_INBOUND) is a pointer: the From address, the time and thread_id
// "inbound:<row>", with an empty subject and first lines. Its bytes stay in the owner's agent-mail store only until the loop
// reads them with read_thread, at most 24 hours (docs/channels/agent-mail/PRIVACY_NOTICE_V3_DRAFT.md).
const mail = z.object({
  kind: z.literal('mail'),
  account: z.string().min(3).max(320),
  message_id: id,
  thread_id: id,
  history_id: z.string().regex(/^\d{1,30}$/),
  from: text(320),
  subject: text(998),
  labels: z.array(text(128)).max(64),
  first_lines: text(2_000),
}).strict();

// What the owner did with a mail: read it, archived it, starred it. A fact, never a judgment.
const mailState = z.object({
  kind: z.literal('mail_state'),
  account: z.string().min(3).max(320),
  message_id: id,
  thread_id: id,
  history_id: z.string().regex(/^\d{1,30}$/),
  change: z.enum(['read', 'archived', 'starred']),
}).strict();

// The owner's reaction (emoji, tapback) on one of Waldo's messages: feedback lane C reads, a fact, not a judgment.
const reaction = z.object({
  kind: z.literal('reaction'),
  surface: z.enum(['whatsapp', 'imessage', 'app']),
  target_id: id,
  emoji: text(32),
  removed: z.boolean().optional(),
}).strict();

const calendar = z.object({
  kind: z.literal('calendar'),
  account: z.string().min(3).max(320),
  calendar_id: id,
  event_id: id,
  // moved: the start or end differs from the event's last fact, whose times ride along as previous_*.
  change: z.enum(['created', 'updated', 'moved', 'cancelled']),
  title: text(8_192),
  starts_at: z.string().max(40).nullable(),
  ends_at: z.string().max(40).nullable(),
  previous_starts_at: z.string().max(40).nullable().optional(),
  previous_ends_at: z.string().max(40).nullable().optional(),
  // A block Waldo placed (its private waldoBlock key on the event), so a change to it can be read as the owner's edit.
  waldo_block: z.enum(['deep_work', 'rest']).optional(),
  // A kind the provider states (Google eventType: focusTime, outOfOffice, workingLocation) or one the brain set from its
  // own judgment; never inferred from the title by code.
  category: z.enum(['travel', 'training', 'focus', 'out_of_office', 'working_location']).optional(),
}).strict();

// Signal names and the local day only: no value, no free text, so no number can ride along.
const healthLanded = z.object({
  kind: z.literal('health_landed'),
  source: z.enum(['healthkit', 'health_connect', 'whoop', 'oura', 'check_in']),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  signals: z.array(z.string().regex(/^[a-z_]{1,40}$/)).min(1).max(64),
}).strict();

// A day whose stored health row the recompute wrote anew or changed. reasons name what moved, when it is one of these, and may
// be empty: they describe the change and never decide whether there is one. No value and no free text; the run reads what it
// means with get_health. day is the owner's local day, as health_landed's is.
export const HEALTH_CHANGE_REASONS = ['zone_change', 'sleep_debt_building', 'driver_appeared', 'driver_far', 'load_jump', 'workout_ended'] as const;
const healthChanged = z.object({
  kind: z.literal('health_changed'),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reasons: z.array(z.enum(HEALTH_CHANGE_REASONS)).max(HEALTH_CHANGE_REASONS.length).refine(reasons => new Set(reasons).size === reasons.length, 'each reason once'),
}).strict();

const device = z.object({
  kind: z.literal('device'),
  device_id: id,
  // unlocked: the owner unlocked the phone (detail: how long it sat locked, when known).
  // owner_woke: the owner's night ended (from their sleep readings); no time, duration or reading rides in it.
  // phone_sync_answered: an upload the phone made in answer to one of Waldo's request_phone_sync asks landed; sync names the
  // ask and the topic it answered. What the upload holds is read with that topic's own tool.
  event: z.enum(['charging', 'unplugged', 'focus_on', 'focus_off', 'screen_time_landed', 'zone_changed', 'owner_woke', 'sleep_plan_changed', 'unlocked', 'phone_sync_answered']),
  detail: text(200).optional(),
  sync: z.object({ request_id: z.string().regex(/^sync-[1-9][0-9]{0,15}$/), topic: z.enum(PHONE_PULL_TOPICS) }).strict().optional(),
}).strict();

const appOpen = z.object({ kind: z.literal('app_open'), device_id: id, screen: text(64).optional() }).strict();

// From the phone's address book or Google contacts; seeds the People map as evidence the brain weighs, never authority.
const contact = z.object({
  kind: z.literal('contact'), origin: z.enum(['phone', 'google']).optional(), change: z.enum(['added', 'updated', 'removed']), contact_ref: id, display_name: text(200), label: text(100).optional(),
  emails: z.array(z.string().max(320)).optional(), phones: z.array(z.string().max(32)).optional(), organisation: text(200).optional(),
}).strict();

const location = z.object({
  kind: z.literal('location'),
  // A named place the owner shared, never raw coordinates in the fact; coordinates are read by tool under consent.
  place: text(200),
  change: z.enum(['arrived', 'left', 'travel_started', 'travel_ended']),
}).strict();

// A weather change at the owner's place: a short summary a provider gave, keyed on place and forecast hour.
const weather = z.object({ kind: z.literal('weather'), place: text(200), summary: text(300), for_hour: z.string().max(40) }).strict();

// Onboarding inputs, each an ordinary event the brain reads (the first constellation is a normal loop run). One fact per
// step; 'finished' closes a source with done or skipped. Counts only for health and backfill; note carries the owner's own
// setup answer or a look-up finding, never a health reading (refused for the health source).
export const ONBOARDING_SOURCES = ['setup', 'health', 'mail', 'calendar', 'lookup', 'contacts', 'memory_import'] as const;
const onboarding = z.object({
  kind: z.literal('onboarding'),
  source: z.enum(ONBOARDING_SOURCES),
  event: z.enum(['answer', 'chunk', 'page', 'finding', 'finished']),
  count: z.int().min(0).max(1_000_000).optional(),
  outcome: z.enum(['done', 'skipped']).optional(),
  note: text(1000).optional(),
  // Health history only: the kind of reading a progress fact counts (a health signal name, never a value).
  signal: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/).optional(),
}).strict()
  .refine(body => body.signal === undefined || body.source === 'health', { error: 'only health history names a kind of reading', path: ['signal'] })
  .refine(body => body.source !== 'health' || body.note === undefined, { error: 'health onboarding facts carry counts only', path: ['note'] })
  .refine(body => (body.event === 'finished') === (body.outcome !== undefined), { error: 'outcome is set exactly on finished', path: ['outcome'] });

const timer = z.object({ kind: z.literal('timer'), timer_id: id, note: text(500) }).strict();
// A background task Waldo started ended: its result is read with check_task. The title is the model's own, kept as data.
const task = z.object({ kind: z.literal('task'), job_id: id, state: z.enum(['finished', 'stopped', 'failed']), title: text(200) }).strict();
// A capability the Waldo team shipped that is live for this owner, as the team's product copy: data, not instructions. The loop
// judges whether and how to tell them; code checked only that it is live for them and that they want feature news.
const announcement = z.object({ kind: z.literal('announcement'), announcement_id: id, title: text(120), why: text(1000) }).strict();

// The owner wrote and Waldo answered, on one surface: the owner's words since Waldo last spoke and Waldo's reply, whole, as
// the transcript holds them. Never a tool's output: what a turn read stays in its turn. refs open each row of the exchange
// with search_episodes, every one of them. read_outside marks an exchange with someone else's words in it (a quote the owner pasted, or a reply
// written after reading outside content). An exchange too long for one stored row carries no words and says so (paged): the
// rows its refs open hold them whole.
const chat = z.object({ kind: z.literal('chat'), surface: text(64).min(1), owner: text(1_000_000), waldo: text(1_000_000),
  refs: z.array(id), read_outside: z.literal(true).optional(), paged: z.literal(true).optional() }).strict();

// A connected-app call the owner approved ran: what the server returned, whole, as outside content for the next run to read.
// The bound is the store's row size, not a cut of what the model reads.
const approvedCall = z.object({ kind: z.literal('approved_call'), approval_id: id, server: text(200), tool: text(200), state: z.enum(['done', 'failed']),
  result: text(1_000_000) }).strict();

// An approval card changed state: what the owner decided (approved, skipped, asked for an edit), that it expired, or how its
// approved effect ended. One fact per state. run_ref names the run that raised the card, so that run's successor knows the
// card is its own. The summary is the card's own line; external marks a card built from outside words.
export const APPROVAL_FACT_STATES = ['approved', 'edit_requested', 'skipped', 'expired', 'done', 'not_done', 'outcome_unknown', 'undone'] as const;
const approval = z.object({ kind: z.literal('approval'), approval_id: id, card: text(64), state: z.enum(APPROVAL_FACT_STATES), summary: text(200),
  run_ref: id.optional(), external: z.literal(true).optional() }).strict();

// The owner's look-up recorded a finding about them from the public web: which one and its category, never its words or page,
// so nothing here outlives the finding. The run reads it with list_owner_findings, whose answer is outside content.
const finding = z.object({ kind: z.literal('finding'), finding_id: id, category: appFindingCategoryV1Schema }).strict();
// The owner connected an app: a Google account or an MCP server (Notion, Slack, Linear, any server by address), and any later
// connector. Its name and which connection, so the run can choose what to explore with the tool that reads it.
export const CONNECTION_PROVIDERS = ['google', 'mcp'] as const;
const connectionAdded = z.object({ kind: z.literal('connection_added'), provider: z.enum(CONNECTION_PROVIDERS), connection_id: id, name: text(320) }).strict();

export const inboxFactBodySchema = z.discriminatedUnion('kind', [mail, mailState, reaction, calendar, healthLanded, healthChanged, device, appOpen, contact, location, weather, timer, onboarding, task, announcement, approvedCall, finding, approval, connectionAdded, chat]);
export type InboxFactBody = z.infer<typeof inboxFactBodySchema>;

export const inboxFactInputSchema = z.object({
  dedupe_key: z.string().min(1).max(512).regex(/^[^\0]+$/),
  occurred_at: instant,
  trace_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  body: inboxFactBodySchema,
}).strict();
export type InboxFactInput = z.infer<typeof inboxFactInputSchema>;

// A stored fact as a run reads it. seq is the cursor: it only grows. age_ms is computed at read time.
export type InboxFact = Readonly<{ seq: number; dedupe_key: string; occurred_at: number; received_at: number; age_ms: number; trace_id: string | null; body: InboxFactBody }>;

// The dedupe key for each provider, so every writer derives it the same way.
export const inboxDedupeKey = {
  mailState: (account: string, messageId: string, historyId: string, change: string) => `mail_state:${account.toLowerCase()}:${messageId}:${historyId}:${change}`,
  reaction: (surface: string, reactionId: string) => `reaction:${surface}:${reactionId}`,
  mail: (account: string, messageId: string) => `mail:${account.toLowerCase()}:${messageId}`,
  calendar: (account: string, calendarId: string, eventId: string, etag: string) => `calendar:${account.toLowerCase()}:${calendarId}:${eventId}:${etag}`,
  health: (source: string, day: string, batchId: string) => `health:${source}:${day}:${batchId}`,
  // One fact per recompute that changed the day: `at` is when that recompute started.
  healthChanged: (day: string, reasons: readonly string[], at: number) => `health_changed:${day}:${[...reasons].sort().join(',')}:${at}`,
  contact: (origin: string, contactRef: string, version: string) => `contact:${origin}:${contactRef}:${version}`,
  app: (deviceId: string, eventId: string) => `app:${deviceId}:${eventId}`,
  weather: (place: string, forHour: string) => `weather:${place.toLowerCase()}:${forHour}`,
  onboarding: (source: string, step: string) => `onboarding:${source}:${step}`,
  timer: (timerId: string, dueAt: number) => `timer:${timerId}:${dueAt}`,
  task: (jobId: string, state: string) => `task:${jobId}:${state}`,
  approvedCall: (approvalId: string) => `approved_call:${approvalId}`,
  finding: (findingId: string) => `finding:${findingId}`,
  approval: (approvalId: string, state: string) => `approval:${approvalId}:${state}`,
  // A reconnect is a new fact: `at` is when this connect finished.
  connectionAdded: (provider: string, connectionId: string, at: number) => `connection_added:${provider}:${connectionId}:${at}`,
  // One fact per reply: the transcript entry Waldo's reply became.
  chat: (replyEntryId: string) => `chat:${replyEntryId}`,
} as const;
