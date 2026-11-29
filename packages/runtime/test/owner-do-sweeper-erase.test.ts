import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { OwnerDO } from '../src/channels/owner-do';

const message = { v: 1 as const, trace_id: 'trace-0001', do_name: 'x', source: 'gmail' as const, dedupe_key: 'k1', received_at: 1, payload: {} };

describe('owner object: sweeper poke and erased-owner ingress', () => {
  it('ensureAlarm arms a dead alarm once and leaves an empty object alone', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName('sweep-owner'));
    await runInDurableObject(stub, async (raw, state) => {
      const instance = raw as unknown as OwnerDO;
      expect(await instance.ensureAlarm()).toBe('no_owner');
      expect(await state.storage.getAlarm()).toBeNull();
      state.storage.kv.put('do_name', 'sweep-owner');
      await state.storage.deleteAlarm();
      expect(await instance.ensureAlarm()).toBe('armed');
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(await instance.ensureAlarm()).toBe('already');
    });
  });
  it('appendIngress drops messages for an erased owner and refuses to guess for a live one', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName('erased-owner'));
    await runInDurableObject(stub, async (raw, state) => {
      const instance = raw as unknown as OwnerDO;
      expect(await instance.appendIngress([message])).toEqual({ state: 'refused', reason: 'erased', dropped: 1 });
      state.storage.kv.put('do_name', 'erased-owner');
      await expect(instance.appendIngress([message])).rejects.toThrow(/no fact converter/);
    });
  });
  it('backfill pages need the account\'s own access and fail loudly without it', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName('backfill-owner'));
    await runInDurableObject(stub, async (raw) => {
      const instance = raw as unknown as OwnerDO;
      await expect(instance.backfillMailPage('someone@example.com', 'newer_than:30d', 50)).rejects.toThrow();
      await expect(instance.backfillCalendarPage('someone@example.com', 0, 86_400_000)).rejects.toThrow();
    });
  });
});
