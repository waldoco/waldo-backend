// The seams the one loop reads through. The inbox belongs to ingress (workstream A); told-today and the outbox
// belong to output (workstream C). Until those land, the in-memory adapters below stand in, and tests use them.

export type InboxFactKind = 'mail' | 'calendar' | 'health' | 'owner_message' | 'device' | 'other';
// A fact is a pointer in words: what happened and which tool reads the rest. A health fact never carries a reading.
export type InboxFact = Readonly<{
  id: string;
  at: number;
  kind: InboxFactKind;
  source: string;
  summary: string;
  read_with?: string;
  // True when the words came from someone outside the owner's people (a stranger's mail): actions after reading it that add
  // or contact a third party need a card.
  external?: boolean;
  // The ingress trace id the fact arrived under (webhook to queue to inbox), so a run's outcome names what woke it.
  trace_id?: string;
  // When the owner's own turn showed this fact before any run read it (inbox/owner-view.ts).
  shown_at?: number;
  // An event of the owner's own conversation (an exchange, a reaction), which their own turns already carry in the transcript
  // and its host lines; a run Waldo starts reads it here.
  conversation?: true;
}>;
export type InboxPage = Readonly<{ facts: readonly InboxFact[]; next: string | null }>;
export type InboxPort = Readonly<{
  // Every fact after the cursor, in arrival order, unfiltered; a long backlog comes in pages, never dropped.
  since(cursor: string | null, limit: number): Promise<InboxPage> | InboxPage;
}>;

// declined: something Waldo chose not to do; a run shows the newest and pages the earlier ones behind told_today.
export type ToldEntry = Readonly<{ at: number; surface: string; words: string; kind: 'said' | 'did' | 'owner_replied' | 'reaction'; declined?: true }>;
export type ToldTodayPort = Readonly<{ today(zone: string, now: number): Promise<readonly ToldEntry[]> }>;

// deliverAt: the epoch ms the message may first go out (the end of the owner's quiet hours); absent, now. replies: answers the
// owner can tap. checkUp: a check-up's message, which goes to whatever surface reaches the owner; on the app it
// raises a silent push and is not copied to a chat surface.
export type OutboxSend = Readonly<{ words: string; idempotencyKey: string; runId: string; deliverAt?: number; replies?: readonly string[]; checkUp?: true }>;
// pending: what runs said that the outbox holds and has not delivered yet (told-today is written on delivery), so a run sees a
// message an earlier run queued a moment ago, or one waiting out the owner's quiet hours.
export type PendingSend = Readonly<{ at: number; words: string; deliverAt?: number }>;
export type OutboxPort = Readonly<{ speak(send: OutboxSend): Promise<Readonly<{ queued: boolean }>>; pending?(): readonly PendingSend[] }>;
// What a loop run says is queued under `loop:<job id>`: Waldo-first, model-written from mail, calendar and memory, so it is
// sent and copied as unasked and an owner's forget reaches it while it waits.
export const LOOP_RECORD_PREFIX = 'loop:';
export const loopRecord = (record: Readonly<{ id: string }>): boolean => record.id.startsWith(LOOP_RECORD_PREFIX);

// Cursors are the fact id strings in arrival order; the stand-in keeps them in memory.
export const memoryInbox = (facts: InboxFact[] = []): InboxPort & Readonly<{ push(fact: InboxFact): void }> => ({
  push: fact => { facts.push(fact); },
  async since(cursor, limit) {
    const start = cursor === null ? 0 : facts.findIndex(fact => fact.id === cursor) + 1;
    const page = facts.slice(start, start + limit);
    return { facts: page, next: start + limit < facts.length ? page.at(-1)!.id : null };
  },
});
export const memoryToldToday = (entries: ToldEntry[] = []): ToldTodayPort & Readonly<{ add(entry: ToldEntry): void }> => ({
  add: entry => { entries.push(entry); },
  async today(_zone, now) { return entries.filter(entry => now - entry.at < 86_400_000); },
});
export const memoryOutbox = (): OutboxPort & Readonly<{ sent: OutboxSend[]; deliverAll(): void }> => {
  const sent: OutboxSend[] = [];
  const waiting = new Map<string, number>();
  return { sent,
    async speak(send) { if (!sent.some(s => s.idempotencyKey === send.idempotencyKey)) { sent.push(send); waiting.set(send.idempotencyKey, Date.now()); } return { queued: true }; },
    pending: () => sent.flatMap(send => waiting.has(send.idempotencyKey) ? [{ at: waiting.get(send.idempotencyKey)!, words: send.words, ...(send.deliverAt === undefined ? {} : { deliverAt: send.deliverAt }) }] : []),
    // Every waiting send goes out; told-today, not the outbox, then holds them.
    deliverAll: () => { waiting.clear(); } };
};
