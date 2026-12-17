import type { ConversationEntry } from '@waldo/contracts';
import { ownerChainRef } from '../context-composer/owner-turn';
import type { FinalRecord } from './telegram-final-outbox';

type History = Readonly<{ entries: readonly ConversationEntry[]; leafId: string | null }>;

// The last message row of one chain. Every chain of an owner shares one history store, so the store's own leaf can sit in another chain.
export const chainLeaf = (entries: readonly ConversationEntry[], chatId: string): string | null =>
  [...entries].reverse().find(entry => entry.chatId === chatId && entry.role !== 'compaction')?.id ?? null;

// A message that reached the owner on WhatsApp alone (a task's answer to work they asked for there) joins the owner's own chain
// once WhatsApp reports it delivered, so the owner's next turn and every run Waldo starts read what was said. This is that
// message's only row: what the app took has its own, and a WhatsApp copy of it has none. Settling it again finds the row.
export const deliveredOnChain = (record: Pick<FinalRecord, 'id' | 'payload' | 'deliveredAt'>) => ({ entries, leafId }: History, ownerRef: string): Readonly<{ entry: ConversationEntry; leafId: string }> => {
  const id = `delivered:${record.id}`, written = entries.find(entry => entry.id === id);
  if (written) return { entry: written, leafId: leafId ?? id };
  const chatId = ownerChainRef('app', ownerRef);
  return { entry: { id, ownerId: ownerRef, chatId, parentId: chainLeaf(entries, chatId), threadAnchorId: null, surface: 'whatsapp',
    modelPayload: record.payload.text, appPayload: record.payload.text, modelProjection: { mode: 'include' }, role: 'assistant', createdAt: record.deliveredAt ?? Date.now() }, leafId: id };
};
