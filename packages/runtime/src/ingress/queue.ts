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
export const enqueueIngress = async (queue: Producer, input: Omit<IngressMessage, 'v' | 'trace_id'> & Readonly<{ trace_id?: string }>): Promise<EnqueueOutcome> => {
  const parsed = ingressMessageSchema.safeParse({ ...input, v: 1, trace_id: input.trace_id ?? newTraceId() });
  if (!parsed.success) return { state: 'refused', reason: 'invalid' };
  if (new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > INGRESS_MESSAGE_MAX_BYTES) return { state: 'refused', reason: 'too_large' };
  await queue.send(parsed.data, { contentType: 'json' });
  return { state: 'queued', trace_id: parsed.data.trace_id };
};

// The slice of Cloudflare's MessageBatch the consumer uses, so tests can drive it.
type QueuedMessage = Readonly<{ id: string; body: unknown; attempts: number; ack(): void; retry(options?: Readonly<{ delaySeconds?: number }>): void }>;
// One call per owner per batch, with that owner's messages in arrival order (Queues guarantees no order across batches;
// the inbox dedupe key and per-source cursors make order irrelevant to correctness).
export type IngressDelivery = (doName: string, messages: readonly IngressMessage[]) => Promise<void>;
export type IngressLog = (line: Readonly<{ event: 'ingress_delivered' | 'ingress_retry' | 'ingress_dead_letter' | 'ingress_malformed'; trace_id: string | null; source: string | null; attempts: number }>) => void;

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
    } catch {
      for (const { message, body } of entries) {
        log({ event: message.attempts > maxRetries ? 'ingress_dead_letter' : 'ingress_retry', trace_id: body.trace_id, source: body.source, attempts: message.attempts });
        message.retry({ delaySeconds: Math.min(300, 5 * 2 ** Math.min(message.attempts, 6)) });
      }
    }
  }));
};
