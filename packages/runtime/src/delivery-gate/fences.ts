// Under ONE_LOOP the model decides whether and when Waldo speaks; code keeps only these fences on a send Waldo starts. Each is a
// hard line, not a judgment: who may receive it (auth), what may leave after outside content (egress), the owner's own quiet
// hours and opt-outs, the provider's rules (WhatsApp's 24-hour window) and a loop breaker against a runaway run. No daily cap,
// no per-class cooldown. The first fence that holds is reported.
export const ONE_LOOP_SWITCH = 'ONE_LOOP' as const;
export const oneLoopOn = (env: Readonly<Record<string, unknown>>): boolean => env[ONE_LOOP_SWITCH] === '1';

// The loop breaker is the loop's (its run lease counts runs per owner per hour and pages on a trip); delivery only reads it.
export type LoopBreakerPort = Readonly<{ tripped(now: number): Readonly<{ until: number }> | null }>;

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
  // The loop's breaker, read through LoopBreakerPort: when it has tripped and until when.
  loopBreaker: Readonly<{ until: number }> | null;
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
  if (!input.ownerAsked && input.loopBreaker && input.loopBreaker.until > input.now) return { verdict: 'hold', reason: 'loop_breaker', until: input.loopBreaker.until };
  return { verdict: 'send' };
};

// The fences for one send, with the breaker read from the loop's port (runLease(sql, now) on the loop branch satisfies it).
export const fencesWithBreaker = (port: LoopBreakerPort, input: Omit<FenceInput, 'loopBreaker'>): FenceVerdict =>
  deliveryFences({ ...input, loopBreaker: port.tripped(input.now) });

// The outbox's defer with the breaker in front: a record Waldo started waits until the breaker's time; an answer to the owner
// (`startedByWaldo` false) goes through the route's own defer as before.
export const breakerDeferral = <R>(defer: (record: R) => Promise<number | null>, breaker: LoopBreakerPort, startedByWaldo: (record: R) => boolean, now: () => number) =>
  async (record: R): Promise<number | null> => (startedByWaldo(record) ? breaker.tripped(now())?.until : undefined) ?? defer(record);
