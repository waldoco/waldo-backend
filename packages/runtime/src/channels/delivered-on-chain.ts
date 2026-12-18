import type { ConversationEntry } from '@waldo/contracts';
import type { OwnerContextCapability } from '../context-composer/owner-turn';
import type { ConversationStore } from './conversation-store';
import { ClosedRunError, type RunEffectScope } from './run-effect-scope';
import type { FinalRecord } from './telegram-final-outbox';
import { IMESSAGE_COPY_PREFIX, WHATSAPP_COPY_PREFIX } from './proactive-surface';

// The last message row of one chain. Every chain of an owner shares one history store, so the store's own leaf can sit in another chain.
export const chainLeaf = (entries: readonly ConversationEntry[], chatId: string): string | null =>
  [...entries].reverse().find(entry => entry.chatId === chatId && entry.role !== 'compaction')?.id ?? null;

// The chain a chat's deliveries join: the chain the owner's turns and Waldo's runs read, admitted afresh as the owner the chat
// is bound to, with the surface its rows are written on.
export type DeliveryChain = Readonly<{ surface: string; admit(scope: RunEffectScope): Promise<OwnerContextCapability>;
  history(context: OwnerContextCapability): ConversationStore; commit<T>(work: () => T): T }>;

// A message that reached the owner on a chat surface (WhatsApp, or iMessage for an owner with no other surface) is on that chat
// under the chat's own message ids, and nothing else wrote it: the app writes its own messages when it takes them, a copy of
// one of those is the app's, and a reply to the owner's turn is written by the turn and never queued here.
export const deliveredByChat = (record: Pick<FinalRecord, 'id' | 'status' | 'providerMessageIds'>): boolean =>
  record.status === 'delivered' && (record.providerMessageIds ?? []).some(Boolean)
    && !record.id.startsWith(WHATSAPP_COPY_PREFIX) && !record.id.startsWith(IMESSAGE_COPY_PREFIX);
export const deliveredRowId = (record: Pick<FinalRecord, 'id'>): string => `delivered:${record.id}`;

// Writes that message, once, as an assistant row at the end of the chain, so the owner's next turn and every run Waldo starts
// read what was said. Its delivery is the row's only writer; settling it again finds the row.
export const writeDelivered = async (record: Pick<FinalRecord, 'id' | 'payload' | 'deliveredAt'>, chain: DeliveryChain): Promise<void> => {
  const started = Date.now(), abort = new AbortController(), id = deliveredRowId(record);
  const scope: RunEffectScope = { runId: id, attempt: crypto.randomUUID(), deadline: started + 60_000, signal: abort.signal, commit: chain.commit,
    admit: () => { if (abort.signal.aborted || Date.now() >= started + 60_000) throw new ClosedRunError(); } };
  try {
    const context = await chain.admit(scope), store = chain.history(context), { entries } = await store.load();
    if (entries.some(entry => entry.id === id)) return;
    const chatId = context.conversationRef, ownerId = context.invocation.verified_authority.principal_ref;
    await store.save([{ id, ownerId, chatId, parentId: chainLeaf(entries, chatId), threadAnchorId: null, surface: chain.surface, role: 'assistant',
      modelPayload: record.payload.text, appPayload: record.payload.text, modelProjection: { mode: 'include' }, createdAt: record.deliveredAt ?? started }], id, scope);
  } finally { abort.abort(); }
};
