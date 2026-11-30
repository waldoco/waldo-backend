import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Admission, DeliveryCandidate } from '@waldo/contracts';
import { computeAdmission } from '../src/delivery-gate/gate';
import { DeliveryGateStore } from '../src/delivery-gate/store';

// The delivery gate as it stands after the one loop: no per-class daily cap, cooldown or counted push budget. A trigger emits
// only its own classes, an expired candidate drops, and a once-ever class is sent once. Exercised the way OwnerDO's calendar
// prep uses it: read, decide, commit.

const USER = 'user-delivery-gate-01';
const at = Date.parse;
let seq = 0;

async function withStore(test: (store: DeliveryGateStore, sql: SqlStorage) => void): Promise<void> {
  const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`delivery-gate-admission-${++seq}`));
  await runInDurableObject(stub, (_instance, state) => test(new DeliveryGateStore(state.storage.sql), state.storage.sql));
}

function admit(store: DeliveryGateStore, user: string, candidate: DeliveryCandidate, now: number): Admission {
  const admission = computeAdmission({ candidate, classState: store.readClassState(user, candidate, now), now });
  store.applyAdmission(user, candidate, admission, now);
  return admission;
}

const prep = (eventId: string, now: number): DeliveryCandidate => ({ push_class: 'pre_activity_spot', trigger: 'pre_activity_spot', event_id: eventId, expires_at: now + 30 * 60_000 });
const adjustment = (eventId: string): DeliveryCandidate => ({ push_class: 'adjustment', sub_kind: 'proposed', trigger: 'patrol', event_id: eventId });
const milestone = (eventId: string): DeliveryCandidate => ({ push_class: 'constellation_first', trigger: 'patrol', event_id: eventId });
const rows = (sql: SqlStorage, table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;

describe('delivery gate admission after the one loop', () => {
  it('sends every candidate a trigger may emit: no cap, cooldown or budget holds or degrades it', async () => {
    await withStore((store) => {
      const now = at('2026-11-30T09:00:00Z');
      for (let i = 0; i < 30; i++) {
        expect(admit(store, USER, prep(`meeting-${i}`, now + i), now + i)).toMatchObject({ verdict: 'send', reason: null, budget_charged: false });
        expect(admit(store, USER, adjustment(`adjustment-${i}`), now + i).verdict).toBe('send');
      }
    });
  });

  it('sends a once-ever class once, across days, and per owner', async () => {
    await withStore((store) => {
      expect(admit(store, USER, milestone('c1'), at('2026-01-01T09:00:00Z')).verdict).toBe('send');
      expect(admit(store, USER, milestone('c2'), at('2026-01-02T09:00:00Z'))).toMatchObject({ verdict: 'drop', reason: 'once_ever_already_sent' });
      expect(admit(store, 'another-owner', milestone('c3'), at('2026-01-02T09:00:00Z')).verdict).toBe('send');
    });
  });

  it('drops an expired candidate and refuses a class the trigger does not own', async () => {
    await withStore((store) => {
      const now = at('2026-11-30T09:00:00Z');
      expect(admit(store, USER, { ...prep('late', now), expires_at: now }, now)).toMatchObject({ verdict: 'drop', reason: 'candidate_expired' });
      expect(() => computeAdmission({ candidate: { push_class: 'pre_activity_spot', trigger: 'patrol', event_id: 'x' }, classState: {}, now })).toThrow();
    });
  });

  it('writes only the once-ever count: the retired cap, cooldown, budget and held tables stay untouched', async () => {
    await withStore((store, sql) => {
      const now = at('2026-11-30T09:00:00Z');
      admit(store, USER, prep('meeting', now), now);
      admit(store, USER, adjustment('adjustment'), now);
      expect(rows(sql, 'class_state')).toBe(0);
      admit(store, USER, milestone('c1'), now);
      expect(rows(sql, 'class_state')).toBe(1);
      for (const table of ['event_cooldowns', 'subkind_state', 'daily_push_budget', 'exempt_telemetry', 'held_candidates']) expect(rows(sql, table)).toBe(0);
    });
  });
});
