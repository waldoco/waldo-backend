import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { approvalDesk } from '../src/channels/approvals';
import { releaseHeldSends } from '../src/channels/send-hold';
import { appCaller } from '../src/channels/surfaces/app';
import { armSendHoldWake, SEND_HOLD_DUE_KEY, WAKE_DUE_KEYS, ALARM_LANES } from '../src/scheduler/alarm-slot';

// The held send's wake survives the object going away: its due key is written with the held row, before anything awaits, and
// the schedule lane's release sends what is due and moves the key to the next held send, or clears it. Synthetic cards only.
const message = (key: string) => ({ channel: 'whatsapp' as const, content: 'On my way.', idempotency_key: key.repeat(64) });

describe('the held send wake', () => {
  it('is one of the owner object\'s wakes, on the schedule lane', () => {
    expect(WAKE_DUE_KEYS).toContain(SEND_HOLD_DUE_KEY);
    expect(ALARM_LANES.schedule).toContain(SEND_HOLD_DUE_KEY);
  });

  it('writes its due key before it awaits, earlier only, and the release sends once and clears it', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`hold-wake-${crypto.randomUUID()}`)), async (_instance, state) => {
      const storage = state.storage;
      let now = Date.now(), n = 0;
      const sends: string[] = [];
      const pending: Promise<void>[] = [];
      const desk = approvalDesk(storage.sql, { owner: 7_000_000_000_002, surface: 'app', call: appCaller(), newId: () => `wake${++n}`, now: () => now, timezone: 'UTC', log: () => {},
        google: async () => null, holdMs: () => 10_000, holdBy: at => { pending.push(armSendHoldWake(storage, at)); },
        sendMessage: async proposal => { sends.push(proposal.content); return { provider_id: `wamid.${sends.length}` }; } });
      const first = await desk.proposeSendMessage(message('a'));
      await desk.decide(first, 'a', 'test');
      // Written with the held row, before the alarm arm resolves.
      expect(storage.kv.get(SEND_HOLD_DUE_KEY)).toBe(now + 10_000);
      now += 2_000;
      const second = await desk.proposeSendMessage(message('b'));
      await desk.decide(second, 'a', 'test');
      expect(storage.kv.get(SEND_HOLD_DUE_KEY)).toBe(now - 2_000 + 10_000);
      await Promise.all(pending);
      expect(await storage.getAlarm()).not.toBeNull();

      const real = Date.now;
      try {
        Date.now = () => now - 2_000 + 10_000;
        now = Date.now();
        await releaseHeldSends(storage, () => desk, () => {}, SEND_HOLD_DUE_KEY);
        expect(sends).toEqual(['On my way.']);
        expect(storage.kv.get(SEND_HOLD_DUE_KEY)).toBe(now + 2_000);
        Date.now = () => now + 2_000;
        now = Date.now();
        await releaseHeldSends(storage, () => desk, () => {}, SEND_HOLD_DUE_KEY);
        expect(sends).toEqual(['On my way.', 'On my way.']);
        expect(storage.kv.get(SEND_HOLD_DUE_KEY)).toBeUndefined();
      } finally { Date.now = real; await storage.deleteAlarm(); }
    });
  });
});
