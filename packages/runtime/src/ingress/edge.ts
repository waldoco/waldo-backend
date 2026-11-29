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

// The app's health notices (readings or settings changed): queued under ONE_LOOP, otherwise the signed direct call.
export type HealthNotifyDirect = Readonly<{ samples(woke?: boolean, workout?: boolean): Promise<void>; settings(): Promise<void> }>;
export const healthNotifier = (env: EdgeQueueEnv, doName: string, direct: HealthNotifyDirect, newId: () => string = () => crypto.randomUUID()): HealthNotifyDirect => ({
  samples: (woke, workout) => queuedEdge(env)
    ? enqueueAtEdge(env, { do_name: doName, source: 'health', dedupe_key: `health:${doName}:${newId()}`, payload: { cause: 'readings', woke: woke === true, workout: workout === true } })
    : direct.samples(woke, workout),
  settings: () => queuedEdge(env)
    ? enqueueAtEdge(env, { do_name: doName, source: 'health', dedupe_key: `health:${doName}:${newId()}`, payload: { cause: 'settings', woke: false, workout: false } })
    : direct.settings(),
});

// iMessage turns and tapbacks: queued under ONE_LOOP (turns keyed on the bridge's own dedup key), otherwise the direct
// call to the owner object. 'queued' and 'failed' are the queue's answers; anything else is the direct call's.
export const routeIMessageTurn = async <T>(env: EdgeQueueEnv, doName: string, handoff: Readonly<{ dedupKey: string }>, direct: () => Promise<T>): Promise<T | 'queued' | 'failed'> => {
  if (!queuedEdge(env)) return direct();
  try { await enqueueAtEdge(env, { do_name: doName, source: 'imessage', dedupe_key: handoff.dedupKey, payload: { kind: 'turn', handoff: JSON.parse(JSON.stringify(handoff)) as Record<string, unknown> } }); return 'queued'; }
  catch { return 'failed'; }
};
export type IMessageTapback = Readonly<{ targetGuid: string; type: string; action: 'add' | 'remove'; occurredAt: string }>;
export const routeIMessageTapback = async <T>(env: EdgeQueueEnv, doName: string, tapback: IMessageTapback, direct: () => Promise<T>): Promise<T | 'queued' | 'failed'> => {
  if (!queuedEdge(env)) return direct();
  const reactionId = JSON.stringify([tapback.targetGuid, tapback.type, tapback.action, tapback.occurredAt]);
  try {
    await enqueueAtEdge(env, { do_name: doName, source: 'imessage', dedupe_key: `imessage-reaction:${reactionId}`,
      payload: { kind: 'reaction', reaction_id: reactionId.slice(0, 256), target_id: tapback.targetGuid.slice(0, 256), emoji: tapback.type.slice(0, 32), removed: tapback.action !== 'add' } });
    return 'queued';
  } catch { return 'failed'; }
};
