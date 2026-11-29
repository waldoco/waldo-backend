import { describe, expect, it } from 'vitest';
import { handleQueueBatch, INGRESS_DLQ, INGRESS_QUEUE } from '../src/ingress/queue-handler';
import { backfillDepsFromEnv } from '../src/inbox/backfill-workflow';

const msg = (id: string, body: unknown) => { const seen: string[] = []; return { seen, m: { id, body, attempts: 1, ack: () => { seen.push('ack'); }, retry: () => { seen.push('retry'); } } }; };
const body = (doName: string, payload: Record<string, unknown> = { a: 1 }) => ({ v: 1, trace_id: 'trace-0001', do_name: doName, source: 'gmail', dedupe_key: 'k', received_at: 1, payload });
const ownerDo = (stubs: Record<string, unknown>) => ({ idFromName: (name: string) => name, get: (id: unknown) => stubs[id as string] });

describe('queue handler', () => {
  it('hands each owner its messages with spilled payloads read back, and retries an owner that cannot take them yet', async () => {
    const got: unknown[] = [];
    const bucket = new Map<string, string>([['ingress/o1/t.json', '{"big":true}']]);
    const r2 = { put: async (k: string, v: string) => { bucket.set(k, v); }, get: async (k: string) => bucket.has(k) ? { text: async () => bucket.get(k)! } : null, delete: async (keys: string | string[]) => { for (const k of [keys].flat()) bucket.delete(k); } };
    const a = msg('1', body('o1', { r2_key: 'ingress/o1/t.json' })), b = msg('2', body('o2'));
    await handleQueueBatch({ queue: INGRESS_QUEUE, messages: [a.m, b.m] }, { ARTIFACTS: r2, OWNER_DO: ownerDo({ o1: { appendIngress: async (m: unknown[]) => { got.push(...m); } }, o2: {} }) });
    expect(got).toMatchObject([{ do_name: 'o1', payload: { big: true } }]);
    expect([a.seen, b.seen]).toEqual([['ack'], ['retry']]);
    expect(bucket.has('ingress/o1/t.json')).toBe(false);
  });

  it('keeps dead letters in R2 and acks them', async () => {
    const kept: string[] = [];
    const d = msg('9', body('o1'));
    await handleQueueBatch({ queue: INGRESS_DLQ, messages: [d.m] }, { ARTIFACTS: { put: async (k: string) => { kept.push(k); }, get: async () => null, delete: async () => undefined } });
    expect([kept, d.seen]).toEqual([['deadletter/o1/9.json'], ['ack']]);
  });

  it('keeps nothing for an erased owner: a dead letter is not written and its spill is deleted; a spill refused at delivery is deleted too', async () => {
    const bucket = new Map<string, string>([['ingress/gone/t.json', '{"big":true}'], ['ingress/gone/u.json', '{"big":true}']]);
    const r2 = { put: async (k: string, v: string) => { bucket.set(k, v); }, get: async (k: string) => bucket.has(k) ? { text: async () => bucket.get(k)! } : null, delete: async (keys: string | string[]) => { for (const k of [keys].flat()) bucket.delete(k); } };
    const erased = { holdsOwner: async () => false, appendIngress: async () => ({ state: 'refused', reason: 'erased' }) };
    const live = { holdsOwner: async () => true };
    const error = console.error; console.error = () => undefined;
    try {
      const d = msg('9', body('gone', { r2_key: 'ingress/gone/t.json' })), k = msg('10', body('here'));
      await handleQueueBatch({ queue: INGRESS_DLQ, messages: [d.m, k.m] }, { ARTIFACTS: r2, OWNER_DO: ownerDo({ gone: erased, here: live }) });
      expect([d.seen, k.seen]).toEqual([['ack'], ['ack']]);
      expect([...bucket.keys()].sort()).toEqual(['deadletter/here/10.json', 'ingress/gone/u.json']);
      const late = msg('11', body('gone', { r2_key: 'ingress/gone/u.json' }));
      await handleQueueBatch({ queue: INGRESS_QUEUE, messages: [late.m] }, { ARTIFACTS: r2, OWNER_DO: ownerDo({ gone: erased }) });
      expect([late.seen, bucket.has('ingress/gone/u.json')]).toEqual([['ack'], false]);
    } finally { console.error = error; }
  });

  it('counts and logs a backlog when the oldest message waited past the threshold, with no owner or payload in the line', async () => {
    const points: unknown[] = [], lines: string[] = [];
    const error = console.error;
    console.error = (line: string) => { lines.push(line); };
    try {
      const counters = { writeDataPoint: (p: unknown) => { points.push(p); } };
      const fresh = msg('1', { ...body('o1'), received_at: Date.now() - 1_000 });
      await handleQueueBatch({ queue: INGRESS_QUEUE, messages: [fresh.m] }, { INGRESS_COUNTERS: counters, OWNER_DO: ownerDo({ o1: { appendIngress: async () => undefined } }) });
      expect(lines.filter(line => line.includes('ingress_backlog'))).toEqual([]);
      const stale = msg('2', { ...body('o1'), received_at: Date.now() - 30 * 60_000 });
      await handleQueueBatch({ queue: INGRESS_QUEUE, messages: [stale.m] }, { INGRESS_COUNTERS: counters, OWNER_DO: ownerDo({ o1: { appendIngress: async () => undefined } }) });
      const alert = lines.find(line => line.includes('ingress_backlog'))!;
      expect(JSON.parse(alert)).toMatchObject({ event: 'ingress_backlog' });
      expect(alert).not.toContain('o1');
      expect(JSON.stringify(points)).toContain('ingress_backlog');
    } finally { console.error = error; }
  });
});

describe('backfill workflow env factory', () => {
  it('reads pages and appends facts through the owner object, and says what the owner object lacks', async () => {
    const params = { do_name: 'o1', account: 'a@example.com', kind: 'mail' as const, connected_at: 0, trace_id: 'trace-0001' };
    const calls: string[] = [];
    const deps = backfillDepsFromEnv({ OWNER_DO: ownerDo({ o1: { backfillMailPage: async (account: string) => { calls.push(account); return { items: [], next: null }; }, appendFacts: async () => 0 } }) }, params);
    await deps.mailPage('q', 50);
    expect(calls).toEqual(['a@example.com']);
    expect(() => deps.calendarPage(0, 1)).toThrow('backfillCalendarPage');
  });
});
