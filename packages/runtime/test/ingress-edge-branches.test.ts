import { describe, expect, it } from 'vitest';
import { healthNotifier, routeIMessageTapback, routeIMessageTurn } from '../src/ingress/edge';
import type { IngressMessage } from '../src/ingress/queue';

const queue = () => { const sent: IngressMessage[] = []; return { sent, env: { ONE_LOOP: '1', INGRESS_QUEUE: { send: async (m: IngressMessage) => { sent.push(m); } } } }; };
const direct = () => { const calls: string[] = []; return { calls, notify: { samples: async (woke?: boolean) => { calls.push(`samples:${woke}`); }, settings: async () => { calls.push('settings'); } } }; };

describe('app health notice edge', () => {
  it('ONE_LOOP on: enqueued with its own key, the owner object is not called', async () => {
    const q = queue(), d = direct();
    const notify = healthNotifier(q.env, 'owner-1', d.notify, () => 'n1');
    await notify.samples(true, false);
    await notify.settings();
    expect(d.calls).toEqual([]);
    expect(q.sent.map(m => [m.do_name, m.source, m.dedupe_key, m.payload])).toEqual([
      ['owner-1', 'health', 'health:owner-1:n1', { cause: 'readings', woke: true, workout: false }],
      ['owner-1', 'health', 'health:owner-1:n1', { cause: 'settings', woke: false, workout: false }]]);
  });

  it('ONE_LOOP off, or no queue bound: the direct signed call runs as before and nothing is queued', async () => {
    for (const env of [{ ONE_LOOP: '0', INGRESS_QUEUE: queue().env.INGRESS_QUEUE }, { ONE_LOOP: '1' }, {}]) {
      const d = direct();
      const notify = healthNotifier(env, 'owner-1', d.notify);
      await notify.samples(true);
      await notify.settings();
      expect(d.calls).toEqual(['samples:true', 'settings']);
    }
  });
});

describe('iMessage edge', () => {
  const handoff = { dedupKey: '["imessage","b1","a1","g1","e1"]', envelope: { text: 'hi' } };
  const tapback = { targetGuid: 'guid-waldo-1', type: 'love', action: 'add' as const, occurredAt: '2026-11-29T08:00:00Z' };

  it('ONE_LOOP on: the turn is enqueued keyed on its dedup key, the tapback as a reaction; the owner object is not called', async () => {
    const q = queue();
    let called = 0;
    expect(await routeIMessageTurn(q.env, 'owner-1', handoff, async () => { called += 1; return 'admitted'; })).toBe('queued');
    expect(await routeIMessageTapback(q.env, 'owner-1', tapback, async () => { called += 1; return null; })).toBe('queued');
    expect(called).toBe(0);
    expect(q.sent[0]).toMatchObject({ do_name: 'owner-1', source: 'imessage', dedupe_key: handoff.dedupKey, payload: { kind: 'turn', handoff } });
    expect(q.sent[1]).toMatchObject({ source: 'imessage', dedupe_key: expect.stringMatching(/^imessage-reaction:/), payload: { kind: 'reaction', target_id: 'guid-waldo-1', emoji: 'love', removed: false } });
    const failing = { ONE_LOOP: '1', INGRESS_QUEUE: { send: async () => { throw new Error('down'); } } };
    expect(await routeIMessageTurn(failing, 'owner-1', handoff, async () => 'admitted')).toBe('failed');
  });

  it('ONE_LOOP off: the direct admission and the direct reaction path run unchanged and nothing is queued', async () => {
    const q = queue();
    const off = { ONE_LOOP: '0', INGRESS_QUEUE: q.env.INGRESS_QUEUE };
    expect(await routeIMessageTurn(off, 'owner-1', handoff, async () => 'duplicate' as const)).toBe('duplicate');
    expect(await routeIMessageTapback(off, 'owner-1', tapback, async () => null)).toBeNull();
    expect(q.sent).toEqual([]);
  });
});
