import type { IMessageStandardReaction } from '@waldo/contracts';
import { STANDARD_REACTION_EMOJI } from '../channels/reactions';
import type { OwnerEntry } from './told-today';

// What the owner did about one of Waldo's messages, from each surface, as told-today owner entries. Ingress (session A's queue
// consumer) calls these after the webhook's signature is verified and writes the result with ToldTodayStore.recordOwner; nothing
// here trusts an unverified payload or decides what the reaction means. The weekly review reads them as feedback.

export type WhatsAppReaction = Readonly<{ id: string; at: number; from: string; targetProviderId: string; emoji: string | null }>;

// The reactions in a WhatsApp Cloud API webhook body (messages of type "reaction"). An empty emoji is the owner taking a reaction
// back. Anything malformed is skipped, never thrown on: the rest of the body is still ingress's to handle.
export const whatsappReactions = (body: unknown): readonly WhatsAppReaction[] => {
  const out: WhatsAppReaction[] = [];
  const entries = (body as { entry?: unknown })?.entry;
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
    for (const message of Array.isArray(change?.value?.messages) ? change.value.messages : []) {
      if (message?.type !== 'reaction') continue;
      const reaction = message.reaction, seconds = Number(message.timestamp);
      if (typeof message.id !== 'string' || typeof message.from !== 'string' || typeof reaction?.message_id !== 'string' || !Number.isSafeInteger(seconds)) continue;
      const emoji = typeof reaction.emoji === 'string' && reaction.emoji.trim() ? reaction.emoji.trim() : null;
      out.push({ id: message.id, at: seconds * 1000, from: message.from, targetProviderId: reaction.message_id, emoji });
    }
  }
  return out;
};

const REMOVED = 'took back their reaction';

export const whatsappReactionEntry = (reaction: WhatsAppReaction): OwnerEntry => ({
  id: `whatsapp:reaction:${reaction.id}`, at: reaction.at, surface: 'whatsapp', kind: 'reaction',
  text: reaction.emoji ?? REMOVED, refersTo: { providerId: reaction.targetProviderId },
});

// An iMessage tapback on one of Waldo's messages, by the message guid the bridge reports.
export const imessageTapbackEntry = (tapback: Readonly<{ id: string; at: number; targetGuid: string; reaction: IMessageStandardReaction; removed: boolean }>): OwnerEntry => ({
  id: `imessage:tapback:${tapback.id}`, at: tapback.at, surface: 'imessage', kind: 'reaction',
  text: tapback.removed ? REMOVED : STANDARD_REACTION_EMOJI[tapback.reaction], refersTo: { providerId: tapback.targetGuid },
});

// The app's thumbs on a reply (app-rating.ts keeps the rating itself); null clears it. Keyed by message and time, so a change is a new row.
export const appRatingEntry = (rating: Readonly<{ messageId: string; rating: 'up' | 'down' | null; at: number }>): OwnerEntry => ({
  id: `app:rating:${rating.messageId}:${rating.at}`, at: rating.at, surface: 'app', kind: 'reaction',
  text: rating.rating === 'up' ? '👍' : rating.rating === 'down' ? '👎' : REMOVED, refersTo: { providerId: rating.messageId },
});

// The owner undid one of Waldo's actions, from the activity log or a receipt.
export const undoEntry = (undo: Readonly<{ id: string; at: number; surface: OwnerEntry['surface']; toldId: string }>): OwnerEntry => ({
  id: `undo:${undo.id}`, at: undo.at, surface: undo.surface, kind: 'undo', text: 'undid this', refersTo: { toldId: undo.toldId },
});

// The owner edited what Waldo drafted (a card's message before approving it): the edited words are the feedback.
export const editEntry = (edit: Readonly<{ id: string; at: number; surface: OwnerEntry['surface']; toldId?: string; edited: string }>): OwnerEntry => ({
  id: `edit:${edit.id}`, at: edit.at, surface: edit.surface, kind: 'edit', text: edit.edited, ...(edit.toldId ? { refersTo: { toldId: edit.toldId } } : {}),
});

// The data lane's reaction port (Reaction from its ingress): an emoji on one of Waldo's messages, '' when taken back. Wire as
// deps.reaction = async r => told.recordOwner(ingressReactionEntry(r)).
export const ingressReactionEntry = (reaction: Readonly<{ surface: 'whatsapp' | 'imessage'; message_id: string; target_id: string; emoji: string; at: number }>): OwnerEntry => ({
  id: `${reaction.surface}:reaction:${reaction.message_id}`, at: reaction.at, surface: reaction.surface, kind: 'reaction',
  text: reaction.emoji.trim() || REMOVED, refersTo: { providerId: reaction.target_id },
});
