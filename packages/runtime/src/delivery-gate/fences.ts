// Under ONE_LOOP the model decides whether and when Waldo speaks; code keeps only these fences on a send Waldo starts. Each is a
// hard line, not a judgment: who may receive it (auth), what may leave after outside content (egress), the owner's own quiet
// hours and opt-outs, the provider's rules (WhatsApp's 24-hour window) and a loop breaker against a runaway run. No daily cap,
// no per-class cooldown. The first fence that holds is reported.
export const ONE_LOOP_SWITCH = 'ONE_LOOP' as const;
export const oneLoopOn = (env: Readonly<Record<string, unknown>>): boolean => env[ONE_LOOP_SWITCH] === '1';

// More sends than this to the owner inside the window means a run is looping, not judging.
export const LOOP_BREAKER_SENDS = 8;
export const LOOP_BREAKER_WINDOW_MS = 10 * 60_000;

export type FenceInput = Readonly<{
  now: number;
  // The recipient is the owner on a surface the owner linked and signed for.
  recipientVerified: boolean;
  // The run read outside content (a stranger's mail, a web page) and this send reaches someone other than the owner.
  egressAfterOutsideContent: boolean;
  // The owner turned this surface, or this kind of message, off.
  ownerOptedOut: boolean;
  // When the owner's own quiet hours end, if they are in them now. A send the owner asked for in their own turn is not held.
  quietUntil: number | null;
  ownerAsked: boolean;
  // WhatsApp only: whether the 24-hour customer-service window is open. A closed window holds the send for the knock path.
  whatsappWindowOpen?: boolean;
  // Times of Waldo-first sends to the owner in the loop window, newest last.
  recentSendTimes: readonly number[];
}>;

export type FenceVerdict = Readonly<
  | { verdict: 'send' }
  | { verdict: 'hold'; reason: 'quiet_hours' | 'whatsapp_window' | 'loop_breaker'; until: number | null }
  | { verdict: 'refuse'; reason: 'unverified_recipient' | 'egress_after_outside_content' | 'owner_opted_out' }
>;

export const deliveryFences = (input: FenceInput): FenceVerdict => {
  if (!input.recipientVerified) return { verdict: 'refuse', reason: 'unverified_recipient' };
  if (input.egressAfterOutsideContent) return { verdict: 'refuse', reason: 'egress_after_outside_content' };
  if (input.ownerOptedOut) return { verdict: 'refuse', reason: 'owner_opted_out' };
  if (!input.ownerAsked && input.quietUntil !== null && input.quietUntil > input.now) return { verdict: 'hold', reason: 'quiet_hours', until: input.quietUntil };
  if (input.whatsappWindowOpen === false) return { verdict: 'hold', reason: 'whatsapp_window', until: null };
  const recent = input.recentSendTimes.filter(at => at > input.now - LOOP_BREAKER_WINDOW_MS && at <= input.now);
  if (!input.ownerAsked && recent.length >= LOOP_BREAKER_SENDS) {
    return { verdict: 'hold', reason: 'loop_breaker', until: Math.min(...recent) + LOOP_BREAKER_WINDOW_MS };
  }
  return { verdict: 'send' };
};
