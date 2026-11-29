import { enqueueIngress, type IngressMessage } from './queue';
import { spillStore } from './queue-handler';

// The edge's side of the queue switch. With ONE_LOOP on and the ingress queue bound, a verified webhook is enqueued
// (payloads past the message limit spill to R2) instead of calling the owner object; with either missing, the caller's
// direct path runs unchanged. enqueue throws when the queue cannot take the message, so the webhook answers a retryable
// error and the provider redelivers.
export type EdgeQueueEnv = Readonly<{
  ONE_LOOP?: string;
  INGRESS_QUEUE?: Readonly<{ send(body: IngressMessage, options?: Readonly<{ contentType?: 'json' }>): Promise<void> }>;
  ARTIFACTS?: R2Bucket;
}>;
export const queuedEdge = (env: EdgeQueueEnv): boolean => env.ONE_LOOP === '1' && env.INGRESS_QUEUE !== undefined;

export const enqueueAtEdge = async (env: EdgeQueueEnv, input: Omit<IngressMessage, 'v' | 'trace_id' | 'received_at'>): Promise<void> => {
  const outcome = await enqueueIngress(env.INGRESS_QUEUE!, { ...input, received_at: Date.now() }, env.ARTIFACTS ? spillStore(env.ARTIFACTS) : undefined);
  if (outcome.state === 'refused') {
    console.log(JSON.stringify({ hop: 'ingress_enqueue', ok: false, code: outcome.reason, source: input.source }));
    if (outcome.reason === 'too_large') throw new Error('ingress payload too large to queue');
  }
};

export const toBase64 = (bytes: Uint8Array): string => { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(text); };
export const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), char => char.charCodeAt(0));
