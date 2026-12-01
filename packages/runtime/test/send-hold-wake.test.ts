import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { approvalDesk } from '../src/channels/approvals';
import { OwnerDO } from '../src/channels/owner-do';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { traceBook } from '../src/channels/harness';
import { releaseHeldSends } from '../src/channels/send-hold';
import { appCaller } from '../src/channels/surfaces/app';
import { armSendHoldWake, SEND_HOLD_DUE_KEY, WAKE_DUE_KEYS, ALARM_LANES } from '../src/scheduler/alarm-slot';
import { skipBaselines } from './helpers/baseline-clock';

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

  it('never throws: a surface whose release fails has its due sends closed as not done, and the key follows what is left', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`hold-wake-fail-${crypto.randomUUID()}`)), async (_instance, state) => {
      const storage = state.storage;
      const now = Date.now(); let n = 0;
      const desk = approvalDesk(storage.sql, { owner: 7_000_000_000_003, surface: 'app', call: appCaller(), newId: () => `fail${++n}`, now: () => now - 20_000, timezone: 'UTC', log: () => {},
        google: async () => null, holdMs: () => 10_000, sendMessage: async () => ({ provider_id: 'wamid.never' }) });
      const id = await desk.proposeSendMessage(message('c'));
      await desk.decide(id, 'a', 'test');
      const failed: string[] = [];
      await releaseHeldSends(storage, () => { throw new Error('no desk for this surface'); }, surface => failed.push(surface), SEND_HOLD_DUE_KEY);
      expect(failed).toEqual(['app']);
      expect(storage.sql.exec<{ status: string }>('SELECT status FROM ledger WHERE id = ?', id).one().status).toBe('failed');
      expect(storage.kv.get(SEND_HOLD_DUE_KEY)).toBeUndefined();
    });
  });

  it('the owner object holds an approved send by its switch and its own alarm sends it', async () => {
    const name = `hold-owner-${crypto.randomUUID()}`;
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
      try {
        claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
        state.storage.kv.put('do_name', name); state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
        const owner = new OwnerDO(state, { ...env, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: '42', TELEGRAM_BOT_TOKEN: '1:synthetic-token', UNDO_SEND_HOLD_MS: '10000' } as never) as unknown as
          { setup(channel: string): { ready: Promise<unknown>; desk: ReturnType<typeof approvalDesk> }; alarm(): Promise<void> };
        const runtime = owner.setup('app');
        await runtime.ready;
        const telegramSends: string[] = [];
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input instanceof Request ? input.url : input).includes('/sendMessage')) telegramSends.push(String(JSON.parse(String(init?.body ?? '{}')).text));
          return Response.json({ ok: true, result: { message_id: telegramSends.length, chat: { id: 42 } } });
        });
        const id = await runtime.desk.proposeSendMessage({ ...message('d'), channel: 'telegram' });
        expect((await runtime.desk.decide(id, 'a', 'test')).toast).toBe('Sending');
        const due = state.storage.kv.get<number>(SEND_HOLD_DUE_KEY)!;
        expect(due).toBeGreaterThan(Date.now());
        // The hold runs out: the row and its wake key both fall due, as they do 10 s later.
        state.storage.sql.exec('UPDATE ledger SET hold_until = ? WHERE id = ?', Date.now() - 1, id); state.storage.kv.put(SEND_HOLD_DUE_KEY, Date.now() - 1);
        await skipBaselines(state); await owner.alarm();
        expect(state.storage.sql.exec<{ status: string }>('SELECT status FROM ledger WHERE id = ?', id).one().status).toBe('done');
        expect(telegramSends.filter(text => text === 'On my way.')).toHaveLength(1);
        expect(state.storage.kv.get(SEND_HOLD_DUE_KEY)).toBeUndefined();
      } finally { vi.unstubAllGlobals(); await state.storage.deleteAlarm(); }
    });
  });
});
