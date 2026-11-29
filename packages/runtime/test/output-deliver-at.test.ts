import { describe, expect, it, vi } from 'vitest';
import { TelegramFinalOutbox } from '../src/channels/telegram-final-outbox';

const fixture = () => {
  const data = new Map<string, unknown>(); let now = 1_000;
  const kv = { get: <T>(key: string): T | undefined => structuredClone(data.get(key)) as T | undefined,
    put: (key: string, value: unknown) => { data.set(key, structuredClone(value)); } } as DurableObjectStorage['kv'];
  const outbox = new TelegramFinalOutbox(kv, () => now);
  const input = { id: 'deferred:1', trace: 't', payload: { chat_id: 7, text: 'see you at six' }, ownerSubject: '7', doName: 'owner-7' };
  return { outbox, input, at: (ms: number) => { now = ms; } };
};
const drainWith = (send: (...args: never[]) => Promise<unknown>) => ({ allowed: async () => true, send, settled: async () => undefined });

describe('deferred delivery: a send carrying deliver-at', () => {
  it('is held until its time, then sent once', async () => {
    const f = fixture(), send = vi.fn(async (..._args: never[]) => ({ message_id: 1, chat: { id: 7 } }));
    await f.outbox.enqueue({ ...f.input, deliverAt: 600_000 });
    expect(f.outbox.records()[0]?.dueAt).toBe(600_000);
    f.at(599_999); await f.outbox.drain(drainWith(send));
    expect(send).not.toHaveBeenCalled();
    f.at(600_000); await f.outbox.drain(drainWith(send));
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.outbox.records()[0]?.status).toBe('delivered');
  });
  it('is not pulled forward when the owner writes again on its surface', async () => {
    const f = fixture();
    await f.outbox.enqueue({ ...f.input, deliverAt: 600_000 });
    f.at(5_000); expect(await f.outbox.wake(() => true)).toBe(1);
    expect(f.outbox.records()[0]?.dueAt).toBe(600_000);
  });
  it('is refused at enqueue when it could only arrive after its own expiry, or is not a time', async () => {
    const f = fixture();
    await expect(f.outbox.enqueue({ ...f.input, deliverAt: 600_000, expiresAt: 500_000 })).rejects.toThrow('deliver-at');
    await expect(f.outbox.enqueue({ ...f.input, deliverAt: Number.NaN })).rejects.toThrow('deliver-at');
    expect(f.outbox.records()).toHaveLength(0);
  });
  it('a send without deliver-at is due shortly, as before', async () => {
    const f = fixture();
    await f.outbox.enqueue(f.input);
    expect(f.outbox.records()[0]?.dueAt).toBe(1_250);
  });
});
