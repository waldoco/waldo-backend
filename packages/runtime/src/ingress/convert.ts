import { z } from 'zod';
import { inboxDedupeKey, inboxFactBodySchema, type InboxFactInput } from '@waldo/contracts';
import type { GoogleClient } from '../connectors/google';
import { ingestCalendar, type CalendarTokenBook } from '../inbox/calendar';
import { ingestMail, type MailCursorBook } from '../inbox/mail';
import type { InboxPort } from '../inbox/store';
import { inboundEmailFact } from './email';
import type { IngressMessage } from './queue';

// Queued message -> inbox facts, one converter per source. This is the body of OwnerDO.appendIngress: the owner object
// passes its inbox, its Google access and its existing admissions. Every message becomes facts, or is handed to the
// admission that owns it today (owner chat, inbound email, health recompute); reactions become reaction facts. The payload shape per source is fixed here; the webhook side enqueues exactly these.
export const ingressPayloads = {
  // A Gmail push names the mailbox and its new history point; the read goes from the stored cursor, not from the push.
  gmail: z.strictObject({ account: z.string().min(3).max(320), history_id: z.string().regex(/^\d{1,30}$/) }),
  // A Calendar push names only its channel and message number; the owner object knows which account and calendar it is.
  // The safety poll (ingress/calendar-poll.ts) names the account and calendar whose watch is failing; the owner object
  // reads it only if that watch is still one it polls.
  gcal: z.union([
    z.strictObject({ channel_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), message_number: z.int().nonnegative() }),
    z.strictObject({ poll: z.literal(true), account: z.string().min(3).max(320), calendar_id: z.string().min(1).max(1024) }),
  ]),
  // WhatsApp: one sender's part of a verified Meta payload, with what the edge resolved (subject, origin, zone). Admission
  // is the owner object's existing whatsapp-admit path; reactions in it also become reaction facts.
  whatsapp: z.strictObject({ subject: z.string().min(1).max(200), origin: z.string().max(300), timezone: z.string().max(64).optional(), value: z.record(z.string(), z.unknown()) }),
  // iMessage: the bridge's turn handoff (admitted by the owner object as today) or a tapback (a reaction fact).
  imessage: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('turn'), handoff: z.record(z.string(), z.unknown()) }),
    z.strictObject({ kind: z.literal('reaction'), reaction_id: z.string().min(1).max(256), target_id: z.string().min(1).max(256), emoji: z.string().max(32), removed: z.boolean() }),
  ]),
  // App sync: a fact body of an app-reported kind, with the app's own event id for dedupe.
  app: z.strictObject({ event_id: z.string().regex(/^[A-Za-z0-9_-]{8,96}$/), device_id: z.string().regex(/^[A-Za-z0-9_-]{8,96}$/), at: z.int().nonnegative(), body: z.unknown() }),
  // Inbound email: the delivery the Email Worker built (raw message base64), admitted by the owner object as today, plus a
  // mail fact from its headers.
  inbound_email: z.strictObject({ handle: z.string().min(3).max(320), message_id: z.string().max(998).nullable(), from: z.string().max(320), subject: z.string().max(998), first_lines: z.string().max(500), at: z.int().nonnegative(), delivery: z.record(z.string(), z.unknown()) }),
  // A health-plane notice from the app's upload (readings or settings changed): handed to the owner object's recompute.
  health: z.strictObject({ cause: z.enum(['readings', 'settings']), woke: z.boolean(), workout: z.boolean() }),
} as const;
const APP_KINDS: ReadonlySet<string> = new Set(['health_landed', 'device', 'app_open', 'location', 'reaction']);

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
  // Whether the safety poll may read this calendar now (its watch is failing or lapsed); absent, a poll message is skipped.
  calendarPolled?(account: string, calendarId: string): boolean;
  // The owner object's existing admissions, unchanged: each returns once the input is durably admitted (or a duplicate).
  admitWhatsApp(input: z.infer<typeof ingressPayloads.whatsapp>): Promise<void>;
  admitIMessageTurn(handoff: Record<string, unknown>): Promise<void>;
  admitAgentMail(delivery: Record<string, unknown>): Promise<void>;
  healthSamples(notice: z.infer<typeof ingressPayloads.health>): Promise<void>;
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
  const channel = !push.success ? null
    : 'poll' in push.data ? (deps.calendarPolled?.(push.data.account, push.data.calendar_id) ? { account: push.data.account, calendarId: push.data.calendar_id } : null)
    : deps.calendarChannel(push.data.channel_id, push.data.message_number);
  const google = channel ? await deps.google(channel.account) : null;
  if (!channel || !google) { tally.skipped += 1; return; }
  const read = await ingestCalendar({ account: channel.account, calendarId: channel.calendarId, from: deps.calendarFrom(), google, inbox: deps.inbox, tokens: deps.calendarTokens, traceId: message.trace_id });
  if (read.state === 'read') tally.facts += read.inserted;
};
type WaMessage = { id?: unknown; type?: unknown; reaction?: { message_id?: unknown; emoji?: unknown } };
const whatsapp: Converter = async (message, deps, tally) => {
  const event = ingressPayloads.whatsapp.safeParse(message.payload);
  if (!event.success) { tally.skipped += 1; return; }
  await deps.admitWhatsApp(event.data);
  tally.handed += 1;
  const messages = Array.isArray(event.data.value.messages) ? event.data.value.messages as WaMessage[] : [];
  for (const entry of messages) {
    if (entry?.type !== 'reaction' || typeof entry.id !== 'string' || typeof entry.reaction?.message_id !== 'string') continue;
    const emoji = typeof entry.reaction.emoji === 'string' ? entry.reaction.emoji : '';
    append(deps, tally, { dedupe_key: inboxDedupeKey.reaction('whatsapp', entry.id), occurred_at: message.received_at, trace_id: message.trace_id,
      body: { kind: 'reaction', surface: 'whatsapp', target_id: entry.reaction.message_id.slice(0, 256), emoji: emoji.slice(0, 32), ...(emoji ? {} : { removed: true }) } });
  }
};
const imessage: Converter = async (message, deps, tally) => {
  const event = ingressPayloads.imessage.safeParse(message.payload);
  if (!event.success) { tally.skipped += 1; return; }
  if (event.data.kind === 'turn') { await deps.admitIMessageTurn(event.data.handoff); tally.handed += 1; return; }
  append(deps, tally, { dedupe_key: inboxDedupeKey.reaction('imessage', event.data.reaction_id), occurred_at: message.received_at, trace_id: message.trace_id,
    body: { kind: 'reaction', surface: 'imessage', target_id: event.data.target_id, emoji: event.data.emoji, ...(event.data.removed ? { removed: true } : {}) } });
};
const healthNotice: Converter = async (message, deps, tally) => {
  const notice = ingressPayloads.health.safeParse(message.payload);
  if (!notice.success) { tally.skipped += 1; return; }
  await deps.healthSamples(notice.data);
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
  await deps.admitAgentMail(mail.data.delivery);
  tally.handed += 1;
  append(deps, tally, inboundEmailFact({ handle: mail.data.handle, messageId: mail.data.message_id, from: mail.data.from, subject: mail.data.subject, firstLines: mail.data.first_lines, receivedAt: mail.data.at, traceId: message.trace_id }));
};
const CONVERTERS: Readonly<Record<IngressMessage['source'], Converter>> = { gmail, gcal, whatsapp, imessage, app: appEvent, health: healthNotice, inbound_email: inboundEmail };

// A malformed payload is skipped (the queue cannot fix it); a provider failure throws, so the owner's batch is retried and
// the dedupe keys absorb what was already appended.
export const applyIngress = async (messages: readonly IngressMessage[], deps: IngressDeps): Promise<IngressOutcome> => {
  const tally: Tally = { facts: 0, handed: 0, skipped: 0 };
  for (const message of messages) await CONVERTERS[message.source](message, deps, tally);
  return { ...tally };
};
