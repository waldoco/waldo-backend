import { z } from 'zod';

// Ingress through Cloudflare Queues (rebuild decision 13). A webhook is verified first (signature, token, OIDC), then
// enqueued with the provider's dedupe key and one trace id, and answered at once; the consumer hands each message to the
// owner's Durable Object, the only writer, which turns it into inbox facts. Delivery may repeat, so the dedupe key is
// applied again at the inbox table. A message that keeps failing goes to the dead-letter queue after max_retries; its
// last attempt is logged as an alert line.
//
// Queue storage holds the payload for up to the retention period: a WhatsApp or inbound-mail payload can carry text the
// owner typed, health included. Payloads stay pointers where the provider allows (Gmail and Calendar pushes carry ids
// only). Messages are at most 128 KB (Cloudflare's limit, metadata included); a larger payload is refused at enqueue.
export const INGRESS_SOURCES = ['gmail', 'gcal', 'whatsapp', 'imessage', 'inbound_email', 'app', 'health'] as const;
export const INGRESS_MESSAGE_MAX_BYTES = 120_000;
export const traceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const ingressMessageSchema = z.strictObject({
  v: z.literal(1),
  trace_id: traceIdSchema,
  do_name: z.string().min(1).max(240),
  source: z.enum(INGRESS_SOURCES),
  dedupe_key: z.string().min(1).max(512),
  received_at: z.int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
});
export type IngressMessage = z.infer<typeof ingressMessageSchema>;

export const newTraceId = (): string => crypto.randomUUID().replaceAll('-', '');

type Producer = Readonly<{ send(body: IngressMessage, options?: Readonly<{ contentType?: 'json' }>): Promise<void> }>;
export type EnqueueOutcome = Readonly<{ state: 'queued'; trace_id: string }> | Readonly<{ state: 'refused'; reason: 'invalid' | 'too_large' }>;

// Called after the webhook is verified, never before.
// Where a payload too large for a queue message is kept; the message carries { r2_key } instead and the consumer reads it
// back. Keys sit under ingress/<do_name>/ so erasure deletes them by prefix.
export type IngressSpill = Readonly<{ put(key: string, body: string): Promise<void>; get(key: string): Promise<string | null>; delete(keys: readonly string[]): Promise<void> }>;
export const spillKey = (doName: string, traceId: string): string => `ingress/${encodeURIComponent(doName)}/${traceId}.json`;

export const enqueueIngress = async (queue: Producer, input: Omit<IngressMessage, 'v' | 'trace_id'> & Readonly<{ trace_id?: string }>, spill?: IngressSpill): Promise<EnqueueOutcome> => {
  const parsed = ingressMessageSchema.safeParse({ ...input, v: 1, trace_id: input.trace_id ?? newTraceId() });
  if (!parsed.success) return { state: 'refused', reason: 'invalid' };
  let body = parsed.data;
  if (new TextEncoder().encode(JSON.stringify(body)).byteLength > INGRESS_MESSAGE_MAX_BYTES) {
    if (!spill) return { state: 'refused', reason: 'too_large' };
    const key = spillKey(body.do_name, body.trace_id);
    await spill.put(key, JSON.stringify(body.payload));
    body = { ...body, payload: { r2_key: key } };
  }
  await queue.send(body, { contentType: 'json' });
  return { state: 'queued', trace_id: parsed.data.trace_id };
};

// The slice of Cloudflare's MessageBatch the consumer uses, so tests can drive it.
type QueuedMessage = Readonly<{ id: string; body: unknown; attempts: number; ack(): void; retry(options?: Readonly<{ delaySeconds?: number }>): void }>;
// One call per owner per batch, with that owner's messages in arrival order (Queues guarantees no order across batches;
// the inbox dedupe key and per-source cursors make order irrelevant to correctness).
// The payload as the provider sent it, read back from R2 when it was spilled at enqueue.
export const ingressPayload = async (message: IngressMessage, spill?: IngressSpill): Promise<Record<string, unknown>> => {
  const key = message.payload.r2_key;
  if (typeof key !== 'string' || Object.keys(message.payload).length !== 1) return message.payload;
  if (!spill || !key.startsWith(`ingress/${encodeURIComponent(message.do_name)}/`)) throw new Error('ingress payload unavailable');
  const text = await spill.get(key);
  if (text === null) throw new Error('ingress payload missing');
  return JSON.parse(text) as Record<string, unknown>;
};

export type IngressDelivery = (doName: string, messages: readonly IngressMessage[]) => Promise<void>;
// Why a delivery failed, as a closed code. Only the error's message survives the owner object's RPC boundary, and it can
// carry provider text (an address in a Google error), so it is matched here and never logged.
export type IngressFailure = 'google_auth' | 'google_forbidden' | 'google_rate' | 'google_unavailable' | 'google_other' | 'provider_shape'
  | 'no_mail_access' | 'spill_missing' | 'owner_unavailable' | 'schema' | 'storage' | 'code' | 'network' | 'other';
export const ingressFailure = (error: unknown): IngressFailure => {
  const text = error instanceof Error ? error.message : '';
  const status = /^google (\d{3}):/.exec(text)?.[1];
  if (/^google token failed/.test(text) || status === '401') return 'google_auth';
  if (status === '403') return 'google_forbidden';
  if (status === '429') return 'google_rate';
  if (status?.startsWith('5') || /^google token transient/.test(text)) return 'google_unavailable';
  if (status || /^google token/.test(text)) return 'google_other';
  if (/^invalid (Gmail|Calendar) .*(response|request)$/.test(text) || text === 'mail baseline unavailable') return 'provider_shape';
  if (text === 'no mail access for this connection') return 'no_mail_access';
  if (text === 'ingress payload missing') return 'spill_missing';
  if (text === 'owner object cannot take ingress yet' || text === 'owner objects unavailable') return 'owner_unavailable';
  // A contract parse (a Zod issue list), the owner object's SQLite, or a programming error: matched on the opening words.
  if (/^\[\s*\{/.test(text)) return 'schema';
  if (/^SQLITE_|^no such (table|column)|constraint failed/.test(text)) return 'storage';
  if (/^Network connection lost|aborted due to timeout|^fetch failed|^The operation was aborted/.test(text)) return 'network';
  if (/^Cannot read properties of|is not a function$|is not iterable$/.test(text)) return 'code';
  return 'other';
};
const ERROR_NAMES = ['TypeError', 'RangeError', 'SyntaxError', 'ZodError', 'Error'] as const;
export type IngressErrorName = typeof ERROR_NAMES[number] | 'DOMException' | 'other';
export const ingressErrorName = (error: unknown): IngressErrorName => {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) return 'DOMException';
  if (!(error instanceof Error)) return 'other';
  return (ERROR_NAMES as readonly string[]).includes(error.name) ? error.name as IngressErrorName : 'other';
};
export type IngressLog = (line: Readonly<{ event: 'ingress_delivered' | 'ingress_retry' | 'ingress_dead_letter' | 'ingress_malformed'; trace_id: string | null; source: string | null; attempts: number; cause?: IngressFailure; error_name?: IngressErrorName; do_name?: string }>) => void;

// Messages are grouped per owner, so each owner's Durable Object is called once per batch (backpressure); one owner's failure
// never holds another's. A malformed body is acked and logged (retrying cannot fix it). A failed delivery retries that
// owner's messages with backoff; an attempt past maxRetries is logged as dead-lettered, since Cloudflare moves it to the
// dead-letter queue after that retry. Payloads over the size limit go to R2 at enqueue with a pointer in the message.
export const consumeIngress = async (batch: Readonly<{ messages: readonly QueuedMessage[] }>, deliver: IngressDelivery, log: IngressLog, maxRetries: number): Promise<void> => {
  const owners = new Map<string, { message: QueuedMessage; body: IngressMessage }[]>();
  for (const message of batch.messages) {
    const parsed = ingressMessageSchema.safeParse(message.body);
    if (!parsed.success) { log({ event: 'ingress_malformed', trace_id: null, source: null, attempts: message.attempts }); message.ack(); continue; }
    owners.set(parsed.data.do_name, [...(owners.get(parsed.data.do_name) ?? []), { message, body: parsed.data }]);
  }
  await Promise.all([...owners.entries()].map(async ([doName, entries]) => {
    try {
      await deliver(doName, entries.map(entry => entry.body));
      for (const { message, body } of entries) { message.ack(); log({ event: 'ingress_delivered', trace_id: body.trace_id, source: body.source, attempts: message.attempts }); }
    } catch (error) {
      const cause = ingressFailure(error), errorName = ingressErrorName(error);
      for (const { message, body } of entries) {
        log({ event: message.attempts > maxRetries ? 'ingress_dead_letter' : 'ingress_retry', trace_id: body.trace_id, source: body.source, attempts: message.attempts, cause, error_name: errorName, do_name: doName });
        message.retry({ delaySeconds: Math.min(300, 5 * 2 ** Math.min(message.attempts, 6)) });
      }
    }
  }));
};

// The dead-letter queue's own consumer: every message there is an alert line (bounded labels, no payload) and is acked
// after it is kept for replay under deadletter/<do_name>/, which erasure also covers. A dead letter for an owner that was
// erased (or never set up) is not kept, and its spilled payload is deleted, so nothing of an erased owner is written again.
export type DeadLetterKeep = Readonly<{ put(key: string, body: string): Promise<void>; erased?(doName: string): Promise<boolean>; dropSpill?(key: string): Promise<void> }>;
export const consumeDeadLetters = async (batch: Readonly<{ messages: readonly QueuedMessage[] }>, keep: DeadLetterKeep, alert: (line: Readonly<{ event: 'ingress_dlq'; source: string | null; trace_id: string | null }>) => void): Promise<number> => {
  let kept = 0;
  for (const message of batch.messages) {
    const parsed = ingressMessageSchema.safeParse(message.body);
    const doName = parsed.success ? parsed.data.do_name : 'unknown';
    try {
      if (parsed.success && keep.erased && await keep.erased(doName)) {
        const spilled = parsed.data.payload.r2_key;
        if (typeof spilled === 'string' && spilled.startsWith(`ingress/${encodeURIComponent(doName)}/`)) await keep.dropSpill?.(spilled);
        alert({ event: 'ingress_dlq', source: parsed.data.source, trace_id: parsed.data.trace_id });
        message.ack();
        continue;
      }
      await keep.put(`deadletter/${encodeURIComponent(doName)}/${message.id}.json`, JSON.stringify(message.body));
      kept += 1;
      alert({ event: 'ingress_dlq', source: parsed.success ? parsed.data.source : null, trace_id: parsed.success ? parsed.data.trace_id : null });
      message.ack();
    } catch { message.retry({ delaySeconds: 60 }); }
  }
  return kept;
};

// Backlog alert: Queues has no in-Worker backlog read, so the consumer measures it from the batch itself: a message whose
// received_at is older than the threshold has waited that long in the queue (or in retries).
export const INGRESS_BACKLOG_ALERT_MS = 10 * 60_000;
export const backlogAlert = (oldestAgeMs: number | null, thresholdMs = INGRESS_BACKLOG_ALERT_MS): boolean => oldestAgeMs !== null && oldestAgeMs > thresholdMs;
export const oldestAge = (messages: readonly Readonly<{ body: unknown }>[], now: number): number | null => {
  const ages = messages.flatMap(message => { const parsed = ingressMessageSchema.safeParse(message.body); return parsed.success ? [now - parsed.data.received_at] : []; });
  return ages.length ? Math.max(...ages) : null;
};
