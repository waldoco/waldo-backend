import { describe, expect, it } from 'vitest';
import { realtimeTriage, watchesPerAccount } from '../src/channels/calendar-set';

describe('per-account push watches', () => {
  it('run under ONE_LOOP whatever the triage switch says, and with triage on as before', () => {
    const cases = [
      [{ ONE_LOOP: '1' }, true],
      [{ ONE_LOOP: '1', WALDO_DAY_STATE: '1', GOOGLE_REALTIME_TRIAGE: '0' }, true],
      [{ WALDO_DAY_STATE: '1', GOOGLE_REALTIME_TRIAGE: '1' }, true],
      [{ WALDO_DAY_STATE: '1', GOOGLE_REALTIME_TRIAGE: '0' }, false],
      [{}, false],
    ] as const;
    for (const [env, on] of cases) expect([env, watchesPerAccount(env)]).toEqual([env, on]);
    // The triage turn itself stays on its own switch.
    expect(realtimeTriage({ ONE_LOOP: '1' } as never)).toBe(false);
  });
});
