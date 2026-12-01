import type { ReactionDelivery } from '@waldo/contracts';
import { ClosedRunError, type RunEffectScope } from './run-effect-scope';
import type { TapbackPort } from '../tools/live/react-to-message';

// The one reaction a WhatsApp turn holds, on the owner's message it answers: sent at once, after the reply, or in its place.
// alone: it is the turn's whole answer. sent: whether its one send went; 'failed' also covers a send that may have gone, which
// is never repeated and closes reactions for the rest of the turn.
export type WhatsAppTurnReaction = { emoji: string; alone: boolean; sent: 'no' | 'yes' | 'failed' };
type Active = { scope: RunEffectScope; wamid: string; reaction?: WhatsAppTurnReaction };
type Turn = Readonly<{ runScope?: RunEffectScope }>;

// How a reaction that stood for the reply reads in the model's history: a host note, so a later turn knows Waldo reacted and
// does not take the bare emoji for a message it wrote.
export const reactedNote = (emoji: string): string => `[You reacted ${emoji} to the owner's message instead of replying in words.]`;

export const whatsAppReactions = (active: () => Active | null, send: (wamid: string, emoji: string) => Promise<unknown>) => {
  const running = (scope: RunEffectScope) => {
    const turn = active();
    if (!turn || turn.scope.runId !== scope.runId || turn.scope.attempt !== scope.attempt) throw new ClosedRunError();
    return turn;
  };
  const ofTurn = (turn: Turn) => { const now = active(); return now?.wamid && now.scope.runId === turn.runScope?.runId ? now : null; };
  const sendOnce = async (turn: Active, scope: RunEffectScope | undefined): Promise<boolean> => {
    const reaction = turn.reaction;
    if (!reaction || reaction.sent === 'failed') return false;
    if (reaction.sent === 'yes') return true;
    scope?.admit();
    reaction.sent = 'failed';
    const sent = await send(turn.wamid, reaction.emoji).catch(() => undefined);
    if (sent !== undefined) reaction.sent = 'yes';
    return sent !== undefined;
  };
  const port: TapbackPort = {
    anyEmoji: true,
    ready: async () => { const turn = active(); return !!turn?.wamid && turn.reaction?.sent !== 'failed'; },
    freeze: (emoji: string, scope: RunEffectScope, delivery: ReactionDelivery) => {
      const turn = running(scope);
      if (turn.reaction && turn.reaction.emoji !== emoji) return 'conflict';
      turn.reaction = { emoji, alone: turn.reaction?.alone === true || delivery === 'instead_of_reply', sent: turn.reaction?.sent ?? 'no' };
      return 'queued';
    },
    sendNow: async scope => sendOnce(running(scope), scope),
  };
  return {
    port,
    // After the reply: best effort, unless the reaction is the turn's whole answer, whose failure fails the turn.
    deliver: async (turn: Turn) => { const now = ofTurn(turn); if (now?.reaction && !await sendOnce(now, turn.runScope)) throw new Error('whatsapp reaction not sent'); },
    answeredWith: (turn: Turn): string | null => { const reaction = ofTurn(turn)?.reaction; return reaction?.alone ? reaction.emoji : null; },
  };
};
