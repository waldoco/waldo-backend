import { counter, type CounterSource } from '../observability/counters';
import { backlogAlert, consumeDeadLetters, consumeIngress, ingressPayload, oldestAge, type IngressMessage, type IngressSpill } from './queue';

// The Worker's queue() handler. waldo-ingress messages are grouped per owner and handed to that owner's Durable Object
// (OwnerDO.appendIngress, the only writer, which turns them into inbox facts); waldo-ingress-dlq messages are kept for
// replay in R2 with an alert. Spilled payloads and dead letters live in the ARTIFACTS bucket under ingress/ and deadletter/.
export const INGRESS_QUEUE = 'waldo-ingress';
export const INGRESS_DLQ = 'waldo-ingress-dlq';
export const INGRESS_MAX_RETRIES = 5;

type R2 = Readonly<{ put(key: string, body: string): Promise<unknown>; get(key: string): Promise<{ text(): Promise<string> } | null>; delete(keys: string | string[]): Promise<void> }>;
type OwnerStub = Readonly<{ appendIngress?(messages: readonly IngressMessage[]): Promise<unknown>; holdsOwner?(): Promise<boolean> }>;
export type QueueEnv = Readonly<{
  OWNER_DO?: Readonly<{ idFromName(name: string): unknown; get(id: unknown): unknown }>;
  ARTIFACTS?: R2;
  INGRESS_COUNTERS?: Readonly<{ writeDataPoint(point: Readonly<{ blobs?: string[]; doubles?: number[]; indexes?: string[] }>): void }>;
}>;
type Batch = Readonly<{ queue: string; messages: readonly Readonly<{ id: string; body: unknown; attempts: number; ack(): void; retry(options?: Readonly<{ delaySeconds?: number }>): void }>[] }>;

export const spillStore = (bucket: R2): IngressSpill => ({
  put: async (key, body) => { await bucket.put(key, body); },
  get: async (key) => (await bucket.get(key))?.text() ?? null,
  delete: async (keys) => { if (keys.length) await bucket.delete([...keys]); },
});

export const handleQueueBatch = async (batch: Batch, env: QueueEnv): Promise<void> => {
  const count = counter(env.INGRESS_COUNTERS);
  const source = (value: string | null): CounterSource => (value ?? 'none') as CounterSource;
  if (batch.queue === INGRESS_DLQ) {
    if (!env.ARTIFACTS) { for (const message of batch.messages) message.retry({ delaySeconds: 300 }); return; }
    const bucket = env.ARTIFACTS;
    const owners = env.OWNER_DO;
    await consumeDeadLetters(batch, {
      put: async (key, body) => { await bucket.put(key, body); },
      // The erased-owner check: an owner object whose storage was wiped holds no owner. Without owner objects, keep it.
      ...(owners ? { erased: async (doName: string) => { const stub = owners.get(owners.idFromName(doName)) as OwnerStub; return stub.holdsOwner ? !(await stub.holdsOwner()) : false; } } : {}),
      dropSpill: async key => { await bucket.delete(key); },
    }, line => { count('ingress_dlq', source(line.source)); console.error(JSON.stringify(line)); });
    return;
  }
  // An alert line, no payload or owner: how long the oldest message in this batch waited.
  const age = oldestAge(batch.messages, Date.now());
  if (backlogAlert(age)) { count('ingress_backlog', 'none'); console.error(JSON.stringify({ event: 'ingress_backlog', oldest_age_s: Math.round(age! / 1000) })); }
  const spill = env.ARTIFACTS ? spillStore(env.ARTIFACTS) : undefined;
  await consumeIngress(batch, async (doName, messages) => {
    if (!env.OWNER_DO) throw new Error('owner objects unavailable');
    const stub = env.OWNER_DO.get(env.OWNER_DO.idFromName(doName)) as OwnerStub;
    if (!stub.appendIngress) throw new Error('owner object cannot take ingress yet');
    await stub.appendIngress(await Promise.all(messages.map(async message => ({ ...message, payload: await ingressPayload(message, spill) }))));
    // A spilled payload is the owner's data outside the owner object: once applied it is deleted, so only undelivered ones wait.
    const spilled = messages.flatMap(message => typeof message.payload.r2_key === 'string' && Object.keys(message.payload).length === 1 ? [message.payload.r2_key] : []);
    if (spill && spilled.length) await spill.delete(spilled).catch(() => console.error(JSON.stringify({ event: 'ingress_spill_delete_failed', count: spilled.length })));
  }, line => { count(line.event, source(line.source)); (line.event === 'ingress_dead_letter' ? console.error : console.log)(JSON.stringify(line)); }, INGRESS_MAX_RETRIES);
};
