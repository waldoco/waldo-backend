// The seams the one loop (ONE_LOOP) reads through. The inbox belongs to ingress (workstream A); told-today and the outbox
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
}>;
export type InboxPage = Readonly<{ facts: readonly InboxFact[]; next: string | null }>;
export type InboxPort = Readonly<{
  // Every fact after the cursor, in arrival order, unfiltered; a long backlog comes in pages, never dropped.
  since(cursor: string | null, limit: number): Promise<InboxPage> | InboxPage;
}>;

export type ToldEntry = Readonly<{ at: number; surface: string; words: string; kind: 'said' | 'did' | 'owner_replied' | 'reaction' }>;
export type ToldTodayPort = Readonly<{ today(zone: string, now: number): Promise<readonly ToldEntry[]> }>;

export type OutboxSend = Readonly<{ words: string; idempotencyKey: string; runId: string }>;
export type OutboxPort = Readonly<{ speak(send: OutboxSend): Promise<Readonly<{ queued: boolean }>> }>;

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
export const memoryOutbox = (): OutboxPort & Readonly<{ sent: OutboxSend[] }> => {
  const sent: OutboxSend[] = [];
  return { sent, async speak(send) { if (!sent.some(s => s.idempotencyKey === send.idempotencyKey)) sent.push(send); return { queued: true }; } };
};

// For C: the brain's sync request to the owner's phone (a silent push, or the open socket), asking it to send what it holds
// now. Kinds name what to sync; never a reading. sent is false when no phone can be reached.
export type PhoneSyncKind = 'health' | 'device' | 'location' | 'screen_time';
export type PhoneSyncPort = Readonly<{ request(input: Readonly<{ kinds: readonly PhoneSyncKind[]; reason: string; runId: string }>): Promise<Readonly<{ sent: boolean }>> }>;
export const memoryPhoneSync = (): PhoneSyncPort & Readonly<{ asked: PhoneSyncKind[][] }> => {
  const asked: PhoneSyncKind[][] = [];
  return { asked, async request(input) { asked.push([...input.kinds]); return { sent: true }; } };
};
