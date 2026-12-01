import type { AppApprovalStateV1 } from '../../../contracts/src/app/approvals';
import { REPLACED_REASON, type ApprovalReplaceError, type CardPlacement, type RecipientNotNamedError, type Replacement } from './approvals';

// What a proposing tool tells the model about the card it made, in fixed words, so a reply never points at buttons that are
// not there, says what happened to a card it replaced, and says why nothing was proposed.
const NUMBERED_STATUS = 'sent to the owner as its own message ahead of your reply; it asks them to reply 1 to approve or 2 to skip, and a bare 1 or 2 after your reply answers it. Do not offer numbered choices in your reply.';
// The card already reached the owner as its own message, so a reply that restates it is the same draft twice.
export const CARD_SHOWN_IN_FULL = 'The owner already has that card in full, ahead of your reply: what it does, who it reaches, the exact words, and where to approve it. Do not restate any of it. Add only what the card cannot say, such as how you chose a recipient, or nothing.';
export const proposalStatus = (placement: CardPlacement | undefined, shownHere: string, nothingDone: string): string => {
  const status = placementStatus(placement, shownHere, nothingDone);
  const chat = placement?.chatApprovable ? ` ${GO_AHEAD_STATUS}` : '';
  return `${placement?.hereInFull ? `${status}${chat} ${CARD_SHOWN_IN_FULL}` : `${status}${chat}`} ${CARRY_ON}`;
};
// A card waits on the owner without stopping the task: the rest goes on, and the owner hears what is done and what waits.
export const CARRY_ON = 'The card waits on the owner; it does not end the task. Go on with every part that does not depend on it, then say what you did and what waits on the card. When they decide, you hear it.';
const GO_AHEAD_STATUS = 'The owner can also approve it here in words: when a later message of their own clearly tells you to go ahead with this card, call approve_shown with its id before reading anything else in that turn. If it is unclear whether they mean go ahead, or which card they mean, ask them.';
const placementStatus = (placement: CardPlacement | undefined, shownHere: string, nothingDone: string): string =>
  !placement || placement.hereApprovable ? placement?.numbered ? NUMBERED_STATUS : shownHere
    : placement.handsToApp && placement.chatApprovable ? `The full card is shown here; there is no button for it here. ${nothingDone}`
    : placement.handsToApp && !placement.appApprovable ? `It cannot be approved in chat, and the Waldo app cannot approve it either. ${nothingDone}`
    : placement.handsToApp && placement.here ? `The review is shown here, but it is approved only in the Waldo app; the card carries the link. ${nothingDone}`
    : placement.appApprovable ? `${placement.here ? 'The full review card is in the Waldo app; it could not be shown in full here.'
      : placement.waitsHere ? 'The review card is in the Waldo app; here it goes out when the owner next writes.' : 'The review card is in the Waldo app; it could not be shown here.'} ${nothingDone}`
      : placement.waitsHere ? `The review card goes out here when the owner next writes, so it cannot be approved yet. ${nothingDone}`
        : `Only a summary card could be shown, so it cannot be approved yet. ${nothingDone}`;
// What a proposing tool made with replaces tells the model, in fixed words, so its reply says what happened to the earlier card.
const STILL_WAITING: readonly AppApprovalStateV1[] = ['open', 'review_only', 'edit_requested', 'unconfirmed'];
export const replacementStatus = (replacement: Replacement | null): string => {
  if (!replacement) return '';
  const { approval_id: earlier, state } = replacement;
  if (replacement.replaced) return ` It replaced ${earlier}, which is now closed for the owner as "${REPLACED_REASON}"`;
  if (state === 'superseded') return ` ${earlier} was already closed, so this card replaced nothing.`;
  if (!STILL_WAITING.includes(state)) return ` ${earlier} was not replaced: the owner already decided it (it is ${state}). Tell the owner both exist.`;
  if (replacement.card === 'waiting') return ` ${earlier} closes when this card reaches the owner; until then it is still theirs to decide.`;
  if (replacement.card === 'unapprovable') return ` ${earlier} stays open: this card could not be shown in full anywhere it can be approved, so the owner can still decide the earlier one. Tell the owner.`;
  return ` ${earlier} was not replaced and is still waiting on the owner. Tell the owner both exist.`;
};
// A proposal refused because the card it would replace cannot be closed. Nothing was proposed.
export const replaceRefusal = (replaces: string, error: ApprovalReplaceError): string =>
  `${error.state === 'not_found' ? `${replaces} is not one of your cards` : `${replaces} is no longer waiting on the owner (it is ${error.state})`}, so nothing was proposed. Check raise_approval list, and propose again without replaces if the owner still wants it.`;
export const recipientRefusal = (error: RecipientNotNamedError, act: 'send' | 'invite' = 'send'): string => {
  const one = error.parties.length === 1;
  return act === 'invite'
    ? `Not added: ${error.parties.join(', ')} ${one ? 'is' : 'are'} not who the owner asked you to invite (not in their own words, not reached before, not in their contacts). Ask the owner whether to invite ${one ? 'that address' : 'those addresses'}, then propose again.`
    : `Not sent: ${error.parties.join(', ')} ${one ? 'is' : 'are'} not who the owner asked you to write to (not in their own words, not reached before, not in their contacts). Ask the owner whether to send to ${one ? 'that address' : 'those addresses'}, then propose again.`;
};
