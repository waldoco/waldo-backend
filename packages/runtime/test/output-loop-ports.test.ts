import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { TelegramFinalOutbox } from '../src/channels/telegram-final-outbox';
import { loopOutbox } from '../src/output/loop-outbox';
import { loopToldToday, toldToday } from '../src/output/told-today';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const memoryOutbox = () => {
  const data = new Map<string, unknown>();
  const kv = { get: <V,>(k: string) => structuredClone(data.get(k)) as V | undefined, put: (k: string, v: unknown) => { data.set(k, structuredClone(v)); } } as DurableObjectStorage['kv'];
  return new TelegramFinalOutbox(kv, () => T);
};

describe('adapters to the loop\'s ports', () => {
  it('speak queues one record per idempotency key, refuses the same key with other words, and carries deliver-at', async () => {
    const outbox = memoryOutbox();
    const port = loopOutbox({ enqueue: input => outbox.enqueue(input), address: () => ({ chatId: 7, ownerSubject: '7', doName: 'owner-7' }) });
    expect(await port.speak({ words: 'See you at six.', idempotencyKey: 'job:1:1', runId: 'run-1', deliverAt: T + 3_600_000 })).toEqual({ queued: true });
    expect(await port.speak({ words: 'See you at six.', idempotencyKey: 'job:1:1', runId: 'run-1', deliverAt: T + 3_600_000 })).toEqual({ queued: true });
    await expect(port.speak({ words: 'Other words', idempotencyKey: 'job:1:1', runId: 'run-1', deliverAt: T + 3_600_000 })).rejects.toThrow('identity conflict');
    expect(await port.speak({ words: '  ', idempotencyKey: 'job:2:1', runId: 'run-2' })).toEqual({ queued: false });
    expect(outbox.records().map(r => [r.id, r.dueAt])).toEqual([['loop:job:1:1', T + 3_600_000]]);
  });
  it('today maps told rows to the loop\'s entries, with what was declined, edited or undone in words', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('loop-told')), async (_i, state) => {
      const store = toldToday(state.storage.sql);
      store.recordWaldo({ id: 'a', at: T, surface: 'whatsapp', kind: 'said', text: 'Brief' });
      store.recordWaldo({ id: 'b', at: T + 1, surface: null, kind: 'declined', text: 'reply to Leon', reason: 'he asked for quiet' });
      store.recordOwner({ id: 'c', at: T + 2, surface: 'app', kind: 'undo', text: 'undo', refersTo: { toldId: 'b' } });
      expect(await loopToldToday(store).today('UTC', T + 10)).toEqual([
        { at: T, surface: 'whatsapp', kind: 'said', words: 'Brief' },
        { at: T + 1, surface: 'none', kind: 'did', words: 'chose not to: reply to Leon because he asked for quiet', declined: true },
        { at: T + 2, surface: 'app', kind: 'owner_replied', words: 'undid it' },
      ]);
    });
  });
});
