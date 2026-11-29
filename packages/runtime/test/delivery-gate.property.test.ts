import {
  DELIVERY_POLICY,
  type ClassState,
  type DeliveryCandidate,
  type PushClass,
} from '@waldo/contracts';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeAdmission } from '../src/delivery-gate/gate';

const FETCH_ALERT = 'fetch_alert';
const PRE_ACTIVITY_SPOT = 'pre_activity_spot';
const ADJUSTMENT = 'adjustment';
const CONSTELLATION_FIRST = 'constellation_first';
const MS_PER_MINUTE = 60_000;
const BASE_DAY = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
const PURE_PROPERTY_RUNS = 300;
const SEEDS = { countedBudget: 0x1370001 } as const;

type PolicyAction =
  | 'adjustment'
  | 'brief'
  | 'constellation_first'
  | 'constellation_update'
  | 'fetch_alert'
  | 'intervention_knock'
  | 'pre_activity_spot'
  | 'spot_digest'
  | 'sync_error'
  | 'system_consent';

function alphabeticId(prefix: string, index: number): string {
  let value = index;
  let suffix = '';
  do {
    suffix = String.fromCharCode(97 + (value % 26)) + suffix;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return `${prefix}-${suffix}`;
}

function stateFor(pushClass: PushClass, count = 0, lastSentAt: number | null = null): ClassState {
  return { [pushClass]: { count, last_sent_at: lastSentAt } } as ClassState;
}

function executedAdjustment(eventId: string): DeliveryCandidate {
  return {
    push_class: ADJUSTMENT,
    trigger: 'handoff_act',
    event_id: eventId,
    expires_at: null,
    sub_kind: 'executed',
  };
}

function candidateFor(action: PolicyAction, index: number): DeliveryCandidate {
  const eventId = alphabeticId(action, index);
  switch (action) {
    case 'adjustment':
      return executedAdjustment(eventId);
    case 'brief':
      return { push_class: 'brief', trigger: 'brief', event_id: eventId, expires_at: null };
    case 'constellation_first':
      return {
        push_class: 'constellation_first',
        trigger: 'dreaming_mode',
        event_id: eventId,
        expires_at: null,
      };
    case 'constellation_update':
      return {
        push_class: 'constellation_update',
        trigger: 'dreaming_mode',
        event_id: eventId,
        expires_at: null,
      };
    case 'fetch_alert':
      return {
        push_class: FETCH_ALERT,
        trigger: FETCH_ALERT,
        event_id: eventId,
        expires_at: null,
      };
    case 'intervention_knock':
      return {
        push_class: 'intervention_knock',
        trigger: 'intervention',
        event_id: eventId,
        expires_at: null,
      };
    case 'pre_activity_spot':
      return {
        push_class: PRE_ACTIVITY_SPOT,
        trigger: PRE_ACTIVITY_SPOT,
        event_id: eventId,
        expires_at: null,
      };
    case 'spot_digest':
      return {
        push_class: 'spot_digest',
        trigger: 'dreaming_mode',
        event_id: eventId,
        expires_at: null,
      };
    case 'sync_error':
      return {
        push_class: 'sync_error',
        trigger: 'dreaming_mode',
        event_id: eventId,
        expires_at: null,
      };
    case 'system_consent':
      return {
        push_class: 'system_consent',
        trigger: 'dreaming_mode',
        event_id: eventId,
        expires_at: null,
      };
  }
}

// After the one loop: no cap, cooldown or budget holds a candidate. Whatever classes arrive and however often, each one a trigger
// may emit is sent uncharged, except a once-ever class already sent, which drops.
describe('DeliveryGate fast-check properties', () => {
  it(`sends every eligible candidate uncharged, any sequence, and a once-ever class only once (seed ${SEEDS.countedBudget})`, () => {
    const actions: PolicyAction[] = ['adjustment', 'brief', 'constellation_first', 'constellation_update', 'fetch_alert', 'intervention_knock', 'pre_activity_spot', 'spot_digest', 'sync_error', 'system_consent'];
    fc.assert(fc.property(fc.array(fc.constantFrom(...actions), { maxLength: 60 }), sequence => {
      const sent: Partial<Record<PushClass, number>> = {};
      sequence.forEach((action, index) => {
        const candidate = candidateFor(action, index);
        const classState: ClassState = { [candidate.push_class]: { count: sent[candidate.push_class] ?? 0, last_sent_at: BASE_DAY + index * MS_PER_MINUTE } };
        const admission = computeAdmission({ candidate, classState, now: BASE_DAY + index * MS_PER_MINUTE });
        const policy = DELIVERY_POLICY[candidate.push_class];
        const onceSpent = policy.cap_scope === 'lifetime' && policy.daily_cap !== null && (sent[candidate.push_class] ?? 0) >= policy.daily_cap;
        expect(admission).toMatchObject(onceSpent ? { verdict: 'drop', reason: 'once_ever_already_sent' } : { verdict: 'send', reason: null, budget_charged: false });
        if (admission.verdict === 'send') sent[candidate.push_class] = (sent[candidate.push_class] ?? 0) + 1;
      });
    }), { seed: SEEDS.countedBudget, numRuns: PURE_PROPERTY_RUNS });
  });
});
