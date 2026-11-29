import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ownerLimitsOn } from '../src/channels/owner-do';
import { ensureSchema } from '../src/tracer/schema';

// Under ONE_LOOP the old volume rules stand down: no count, cap or cooldown holds what Waldo says, and no code picks memory
// by the message. Each case is checked with the switch off as well, so the test fails if the gate is lost.
const inObject = <T>(name: string, work: (state: DurableObjectState) => Promise<T> | T) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state); });

describe('ONE_LOOP stands down the old volume rules', () => {
  it('the interrupt book is off with the switch', () => {
    expect(ownerLimitsOn({ PROACTIVE_GATE: '1' })).toBe(true);
    expect(ownerLimitsOn({ PROACTIVE_GATE: '1', ONE_LOOP: '1' })).toBe(false);
  });
});
