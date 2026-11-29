import { z } from 'zod';
import { inboxDedupeKey, inboxFactBodySchema, type InboxFactInput } from '@waldo/contracts';
import type { GoogleClient } from '../connectors/google';
import { ingestCalendar, type CalendarTokenBook } from '../inbox/calendar';
import { ingestMail, type MailCursorBook } from '../inbox/mail';
import type { InboxPort } from '../inbox/store';
import { inboundEmailFact } from './email';
import type { IngressMessage } from './queue';

// Queued message -> inbox facts, one converter per source. This is the body of OwnerDO.appendIngress: the owner object
// passes its inbox and its Google access, and every message becomes facts (or, for owner chat and reactions, is handed to
// the path that owns it). The payload shape per source is fixed here; the webhook side enqueues exactly these.
export const ingressPayloads = {
  // A Gmail push names the mailbox and its new history point; the read goes from the stored cursor, not from the push.
  gmail: z.strictObject({ account: z.string().min(3).max(320), history_id: z.string().regex(/^\d{1,30}$/) }),
  // A Calendar push names only its channel and message number; the owner object knows which account and calendar it is.
  gcal: z.strictObject({ channel_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), message_number: z.int().nonnegative() }),
  // WhatsApp or iMessage: the owner's message (handed to the owner-turn path) or a reaction to one of Waldo's messages (feedback).
  chat: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('message'), message_id: z.string().min(1).max(256), from: z.string().min(1).max(64), text: z.string().max(65_536), at: z.int().nonnegative() }),
    z.strictObject({ kind: z.literal('reaction'), message_id: z.string().min(1).max(256), target_id: z.string().min(1).max(256), emoji: z.string().max(16), at: z.int().nonnegative() }),
  ]),
  // App sync: a fact body of an app-reported kind, with the app's own event id for dedupe.
  app: z.strictObject({ event_id: z.string().regex(/^[A-Za-z0-9_-]{8,96}$/), device_id: z.string().regex(/^[A-Za-z0-9_-]{8,96}$/), at: z.int().nonnegative(), body: z.unknown() }),
  inbound_email: z.strictObject({ handle: z.string().min(3).max(320), message_id: z.string().max(998).nullable(), from: z.string().max(320), subject: z.string().max(998), first_lines: z.string().max(500), at: z.int().nonnegative() }),
} as const;
const APP_KINDS: ReadonlySet<string> = new Set(['health_landed', 'device', 'app_open', 'location']);

export type ChatMessage = Readonly<{ surface: 'whatsapp' | 'imessage'; message_id: string; from: string; text: string; at: number; trace_id: string }>;
export type Reaction = Readonly<{ surface: 'whatsapp' | 'imessage'; message_id: string; target_id: string; emoji: string; at: number; trace_id: string }>;
export type IngressDeps = Readonly<{
  inbox: InboxPort;
  // The owner's Google access for one connected account, or null when that account is no longer connected.
  google(account: string): Promise<Required<Pick<GoogleClient, 'mailFactsPage' | 'calendarDelta'>> | null>;
  mailCursors: MailCursorBook;
  calendarTokens: CalendarTokenBook;
  // The mailbox's current history point, for an account's first read.
  mailBaseline(account: string): Promise<string>;
  calendarFrom(): number;
  // The account and calendar a channel's push is for; null for an unknown channel, a sync push or a redelivery.
  calendarChannel(channelId: string, messageNumber: number): Readonly<{ account: string; calendarId: string }> | null;
  ownerMessage(message: ChatMessage): Promise<void>;
  // Lane C's feedback store for reactions to Waldo's messages.
  reaction(reaction: Reaction): Promise<void>;
}>;
export type IngressOutcome = Readonly<{ facts: number; handed: number; skipped: number }>;

type Tally = { facts: number; handed: number; skipped: number };
type Converter = (message: IngressMessage, deps: IngressDeps, tally: Tally) => Promise<void>;
const append = (deps: IngressDeps, tally: Tally, input: InboxFactInput) => { if (deps.inbox.append(input).state === 'inserted') tally.facts += 1; };

const gmail: Converter = async (message, deps, tally) => {
  const push = ingressPayloads.gmail.safeParse(message.payload);
  const google = push.success ? await deps.google(push.data.account) : null;
  if (!push.success || !google) { tally.skipped += 1; return; }
  const read = await ingestMail({ account: push.data.account, google, inbox: deps.inbox, cursors: deps.mailCursors, baseline: () => deps.mailBaseline(push.data.account), traceId: message.trace_id });
  if (read.state === 'read') tally.facts += read.inserted;
};
const gcal: Converter = async (message, deps, tally) => {
  const push = ingressPayloads.gcal.safeParse(message.payload);
  const channel = push.success ? deps.calendarChannel(push.data.channel_id, push.data.message_number) : null;
  const google = channel ? await deps.google(channel.account) : null;
  if (!channel || !google) { tally.skipped += 1; return; }
  const read = await ingestCalendar({ account: channel.account, calendarId: channel.calendarId, from: deps.calendarFrom(), google, inbox: deps.inbox, tokens: deps.calendarTokens, traceId: message.trace_id });
  if (read.state === 'read') tally.facts += read.inserted;
};
// The owner's chat surfaces share one payload: a message goes to the owner-turn path, a reaction to C's feedback.
const chat: Converter = async (message, deps, tally) => {
  const event = ingressPayloads.chat.safeParse(message.payload);
  if (!event.success) { tally.skipped += 1; return; }
  const surface = message.source as ChatMessage['surface'];
  if (event.data.kind === 'message') await deps.ownerMessage({ surface, message_id: event.data.message_id, from: event.data.from, text: event.data.text, at: event.data.at, trace_id: message.trace_id });
  else await deps.reaction({ surface, message_id: event.data.message_id, target_id: event.data.target_id, emoji: event.data.emoji, at: event.data.at, trace_id: message.trace_id });
  tally.handed += 1;
};
const appEvent: Converter = async (message, deps, tally) => {
  const event = ingressPayloads.app.safeParse(message.payload);
  const body = event.success ? inboxFactBodySchema.safeParse(event.data.body) : null;
  if (!event.success || !body?.success || !APP_KINDS.has(body.data.kind)) { tally.skipped += 1; return; }
  append(deps, tally, { dedupe_key: inboxDedupeKey.app(event.data.device_id, event.data.event_id), occurred_at: event.data.at, trace_id: message.trace_id, body: body.data });
};
const inboundEmail: Converter = async (message, deps, tally) => {
  const mail = ingressPayloads.inbound_email.safeParse(message.payload);
  if (!mail.success) { tally.skipped += 1; return; }
  append(deps, tally, inboundEmailFact({ handle: mail.data.handle, messageId: mail.data.message_id, from: mail.data.from, subject: mail.data.subject, firstLines: mail.data.first_lines, receivedAt: mail.data.at, traceId: message.trace_id }));
};
const CONVERTERS: Readonly<Record<IngressMessage['source'], Converter>> = { gmail, gcal, whatsapp: chat, imessage: chat, app: appEvent, health: appEvent, inbound_email: inboundEmail };

// A malformed payload is skipped (the queue cannot fix it); a provider failure throws, so the owner's batch is retried and
// the dedupe keys absorb what was already appended.
export const applyIngress = async (messages: readonly IngressMessage[], deps: IngressDeps): Promise<IngressOutcome> => {
  const tally: Tally = { facts: 0, handed: 0, skipped: 0 };
  for (const message of messages) await CONVERTERS[message.source](message, deps, tally);
  return { ...tally };
};
