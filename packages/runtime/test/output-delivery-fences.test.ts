import { describe, expect, it } from 'vitest';
import { deliveryFences, oneLoopOn, type FenceInput } from '../src/delivery-gate/fences';
import { computeAdmission } from '../src/delivery-gate/gate';
import { proactiveGate } from '../src/channels/proactive-gate';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const open: FenceInput = { now: NOW, recipientVerified: true, egressAfterOutsideContent: false, ownerOptedOut: false, quietUntil: null, ownerAsked: false, loopBreaker: null };

describe('ONE_LOOP delivery fences', () => {
  it('sends when no fence holds, however many messages went today', () => {
    expect(deliveryFences(open)).toEqual({ verdict: 'send' });
  });
  it('refuses an unverified recipient, egress after outside content, and an owner opt-out, in that order', () => {
    expect(deliveryFences({ ...open, recipientVerified: false, egressAfterOutsideContent: true })).toMatchObject({ verdict: 'refuse', reason: 'unverified_recipient' });
    expect(deliveryFences({ ...open, egressAfterOutsideContent: true, ownerOptedOut: true })).toMatchObject({ reason: 'egress_after_outside_content' });
    expect(deliveryFences({ ...open, ownerOptedOut: true })).toMatchObject({ reason: 'owner_opted_out' });
  });
  it('holds an unasked send to the end of the owner\'s quiet hours; an asked one goes', () => {
    expect(deliveryFences({ ...open, quietUntil: NOW + 3_600_000 })).toEqual({ verdict: 'hold', reason: 'quiet_hours', until: NOW + 3_600_000 });
    expect(deliveryFences({ ...open, quietUntil: NOW + 3_600_000, ownerAsked: true })).toEqual({ verdict: 'send' });
    expect(deliveryFences({ ...open, quietUntil: NOW - 1 })).toEqual({ verdict: 'send' });
  });
  it('holds for a closed WhatsApp window', () => {
    expect(deliveryFences({ ...open, whatsappWindowOpen: false })).toMatchObject({ verdict: 'hold', reason: 'whatsapp_window' });
  });
  it('holds an unasked send while the loop\'s breaker is tripped, and not after', () => {
    expect(deliveryFences({ ...open, loopBreaker: { until: NOW + 60_000 } })).toEqual({ verdict: 'hold', reason: 'loop_breaker', until: NOW + 60_000 });
    expect(deliveryFences({ ...open, loopBreaker: { until: NOW + 60_000 }, ownerAsked: true })).toEqual({ verdict: 'send' });
    expect(deliveryFences({ ...open, loopBreaker: { until: NOW } })).toEqual({ verdict: 'send' });
  });
  it('reads the switch as on only when it is "1"', () => {
    expect(oneLoopOn({ ONE_LOOP: '1' })).toBe(true);
    expect(oneLoopOn({ ONE_LOOP: '0' })).toBe(false);
    expect(oneLoopOn({})).toBe(false);
  });
});

describe('legacy gates under ONE_LOOP', () => {
  it('computeAdmission no longer caps or cools down a class, but still drops an expired candidate', () => {
    const candidate = { event_id: 'e', trigger: 'pre_activity_spot', push_class: 'pre_activity_spot', expires_at: NOW + 1 } as never;
    const exhausted = { pre_activity_spot: { count: 99, last_sent_at: NOW - 1 } } as never;
    const legacy = computeAdmission({ candidate, classState: exhausted, countedSends: 99, now: NOW });
    expect(legacy.verdict).not.toBe('send');
    expect(computeAdmission({ candidate, classState: exhausted, countedSends: 99, now: NOW, oneLoop: true }).verdict).toBe('send');
    expect(computeAdmission({ candidate: { ...(candidate as object), expires_at: NOW } as never, classState: exhausted, countedSends: 0, now: NOW, oneLoop: true }).verdict).toBe('drop');
  });
  it('proactiveGate drops the volume setting but keeps quiet hours', () => {
    const base = { kind: 'mail_followup' as const, flag: '1', ownerEnabled: true, googleConnected: true, now: NOW, timezone: 'UTC', oneLoop: true };
    expect(proactiveGate({ ...base, proactivity: { quiet_start: null, quiet_end: null, volume: 'low' } })).toEqual({ open: true });
    expect(proactiveGate({ ...base, proactivity: { quiet_start: '11:00', quiet_end: '13:00', volume: 'normal' } })).toEqual({ open: false, reason: 'quiet_hours' });
  });
});

describe('once-ever classes under ONE_LOOP', () => {
  it('a lifetime class already sent stays dropped: dedupe, not volume', () => {
    const candidate = { event_id: 'e', trigger: 'constellation_first', push_class: 'constellation_first' } as never;
    expect(computeAdmission({ candidate, classState: { constellation_first: { count: 1, last_sent_at: NOW - 1 } } as never, countedSends: 0, now: NOW, oneLoop: true }))
      .toMatchObject({ verdict: 'drop', reason: 'once_ever_already_sent' });
    expect(computeAdmission({ candidate, classState: {} as never, countedSends: 0, now: NOW, oneLoop: true }).verdict).toBe('send');
  });
});

describe('the loop breaker is read from the loop\'s port', () => {
  it('holds while runLease-shaped tripped() answers, sends when it answers null', async () => {
    const { fencesWithBreaker } = await import('../src/delivery-gate/fences');
    const { loopBreaker: _drop, ...rest } = open;
    expect(fencesWithBreaker({ tripped: at => ({ until: at + 1000 }) }, rest)).toEqual({ verdict: 'hold', reason: 'loop_breaker', until: NOW + 1000 });
    expect(fencesWithBreaker({ tripped: () => null }, rest)).toEqual({ verdict: 'send' });
  });
});
