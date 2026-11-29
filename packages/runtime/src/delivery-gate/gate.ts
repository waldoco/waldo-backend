import type {
  Admission,
  ClassState,
  DeliveryClassCounter,
  DeliveryBudgetTier,
  DeliveryCandidate,
  DeliveryGateReason,
  DeliveryPolicyRow,
  PushClass,
} from '@waldo/contracts';
import { DELIVERY_POLICY, TRIGGER_PUSH_CLASSES } from '@waldo/contracts';

export type GateDecisionInput = {
  candidate: DeliveryCandidate;
  classState: ClassState;
  /** @deprecated read by nothing: per-class daily caps, cooldowns and the counted push budget are retired (one loop). */
  subKindState?: DeliveryClassCounter;
  /** @deprecated read by nothing; see subKindState. */
  countedSends?: number;
  /** @deprecated read by nothing; see subKindState. */
  tier?: DeliveryBudgetTier;
  now: number;
  /** @deprecated read by nothing; see subKindState. */
  timezone?: string;
  /** @deprecated every admission is the one-loop admission now. */
  oneLoop?: boolean;
};

// The one admission left. The model judges whether and when Waldo speaks, so no per-class daily cap, cooldown or counted push
// budget holds a send. What stays: a trigger may only emit the classes it owns, an expired candidate drops, and a once-ever
// class (lifetime scope) is dedupe, sent once. The other fences (quiet hours, follow-ups off, the loop breaker, pause) are
// delivery-gate/fences.ts.
export function computeAdmission(input: GateDecisionInput): Admission {
  const candidate = input.candidate;
  const policy = DELIVERY_POLICY[candidate.push_class];
  assertTriggerCanEmit(candidate);
  if (candidate.expires_at !== undefined && candidate.expires_at !== null && candidate.expires_at <= input.now) {
    return dropAdmission(candidate.push_class, policy, candidate.expires_at, 'candidate_expired');
  }
  const once = input.classState[candidate.push_class];
  if (policy.cap_scope === 'lifetime' && policy.daily_cap !== null && (once?.count ?? 0) >= policy.daily_cap) {
    return dropAdmission(candidate.push_class, policy, candidate.expires_at ?? null, 'once_ever_already_sent');
  }
  return { verdict: 'send', reason: null, channels: channelsFor(policy), collapse_id: collapseIdFor(candidate.push_class, candidate.event_id),
    budget_charged: false, stamped: stamp(candidate.push_class, policy, candidate.expires_at ?? null) };
}

function assertTriggerCanEmit(candidate: DeliveryCandidate): void {
  const policy = DELIVERY_POLICY[candidate.push_class];
  if (!policy.agent_invocable) return;
  if (!TRIGGER_PUSH_CLASSES[candidate.trigger].includes(candidate.push_class)) {
    throw new Error(`trigger ${candidate.trigger} cannot emit ${candidate.push_class}`);
  }
}

function dropAdmission(
  pushClass: PushClass,
  policy: DeliveryPolicyRow,
  expiresAt: number | null,
  reason: DeliveryGateReason,
): Admission {
  return {
    verdict: 'drop',
    reason,
    channels: [],
    collapse_id: null,
    budget_charged: false,
    stamped: stamp(pushClass, policy, expiresAt),
  };
}

function channelsFor(policy: DeliveryPolicyRow): Admission['channels'] {
  const channels: Admission['channels'] = [];
  if (policy.apns) channels.push('apns');
  if (policy.telegram) channels.push('telegram');
  if (policy.feed) channels.push('in_app');
  return channels;
}

function collapseIdFor(pushClass: PushClass, eventId: string): string {
  return DELIVERY_POLICY[pushClass].is_standalone ? `evt:${eventId}` : 'stack';
}

function stamp(
  pushClass: PushClass,
  policy: DeliveryPolicyRow,
  expiresAt: number | null,
): Admission['stamped'] {
  return {
    push_class: pushClass,
    is_standalone: policy.is_standalone,
    budget_exempt: policy.budget === 'exempt',
    expires_at: expiresAt,
  };
}
