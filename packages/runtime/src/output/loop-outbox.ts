import type { FinalRecord } from '../channels/telegram-final-outbox';

// The loop's OutboxPort (tasks/loop-ports.ts on the loop branch), over the delivery outbox: a run's words become one outbox record
// keyed by the run's idempotency key, so a replayed run queues once and the same key with other words is refused. deliverAt is the
// defer outcome ("tell them at 18:00"). Where the record goes (chat id, subject, which surface) is the owner object's, not the run's.
export type LoopOutboxSend = Readonly<{ words: string; idempotencyKey: string; runId: string; deliverAt?: number }>;
type EnqueueInput = Omit<FinalRecord, 'digest' | 'status' | 'dueAt' | 'createdAt' | 'attempts'>;
export type LoopOutboxDeps = Readonly<{
  enqueue(input: EnqueueInput): Promise<void>;
  address(): Pick<EnqueueInput, 'ownerSubject' | 'doName' | 'bot'> & Readonly<{ chatId: number }>;
}>;
export const loopOutbox = (deps: LoopOutboxDeps) => ({
  async speak(send: LoopOutboxSend): Promise<Readonly<{ queued: boolean }>> {
    if (!send.words.trim()) return { queued: false };
    const { chatId, ...where } = deps.address();
    await deps.enqueue({ id: `loop:${send.idempotencyKey}`, trace: send.runId, payload: { chat_id: chatId, text: send.words }, ...where,
      ...(send.deliverAt === undefined ? {} : { deliverAt: send.deliverAt }) });
    return { queued: true };
  },
});
