import { describe, expect, it } from 'vitest';
import { consumeIngress, enqueueIngress, type IngressMessage } from '../src/ingress/queue';

const message = (body: unknown, attempts = 1) => {
  const seen: string[] = [];
  return { seen, m: { id: 'q1', body, attempts, ack: () => { seen.push('ack'); }, retry: (o?: { delaySeconds?: number }) => { seen.push(`retry:${o?.delaySeconds}`); } } };
};

describe('ingress queue', () => {
  it('enqueues a verified push with a trace id and refuses oversize or malformed input', async () => {
    const sent: IngressMessage[] = [];
    const queue = { send: async (body: IngressMessage) => { sent.push(body); } };
    const outcome = await enqueueIngress(queue, { do_name: 'owner-1', source: 'gmail', dedupe_key: 'gmail:a@example.com:200', received_at: 1, payload: { account: 'a@example.com', history_id: '200' } });
    expect(outcome).toMatchObject({ state: 'queued', trace_id: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(sent[0]).toMatchObject({ v: 1, source: 'gmail', trace_id: (outcome as { trace_id: string }).trace_id });
    expect(await enqueueIngress(queue, { do_name: 'o', source: 'app', dedupe_key: 'k', received_at: 1, payload: { text: 'x'.repeat(130_000) } })).toEqual({ state: 'refused', reason: 'too_large' });
    expect(await enqueueIngress(queue, { do_name: '', source: 'app', dedupe_key: 'k', received_at: 1, payload: {} })).toEqual({ state: 'refused', reason: 'invalid' });
    expect(sent).toHaveLength(1);
  });

  it('acks delivered and malformed messages, retries failures with backoff, and logs the dead-letter attempt', async () => {
    const good = { v: 1, trace_id: 'trace-0001', do_name: 'o1', source: 'gcal', dedupe_key: 'k', received_at: 1, payload: {} };
    const ok = message(good), bad = message({ nope: true }), failing = message({ ...good, do_name: 'o2', trace_id: 'trace-0002' }, 2), last = message({ ...good, do_name: 'o2', trace_id: 'trace-0003' }, 6);
    const calls: string[] = [];
    const lines: unknown[] = [];
    await consumeIngress({ messages: [ok.m, bad.m, failing.m, last.m] }, async (doName, ms) => { calls.push(`${doName}:${ms.length}`); if (doName === 'o2') throw new Error('owner busy'); }, line => lines.push(line), 5);
    expect(calls.sort()).toEqual(['o1:1', 'o2:2']);
    expect([ok.seen, bad.seen, failing.seen, last.seen]).toEqual([['ack'], ['ack'], ['retry:20'], ['retry:300']]);
    expect(lines).toEqual(expect.arrayContaining([
      { event: 'ingress_delivered', trace_id: 'trace-0001', source: 'gcal', attempts: 1 },
      { event: 'ingress_malformed', trace_id: null, source: null, attempts: 1 },
      { event: 'ingress_retry', trace_id: 'trace-0002', source: 'gcal', attempts: 2, cause: 'other', error_name: 'Error', do_name: 'o2' },
      { event: 'ingress_dead_letter', trace_id: 'trace-0003', source: 'gcal', attempts: 6, cause: 'other', error_name: 'Error', do_name: 'o2' },
    ]));
  });

  it('names why a delivery failed with a closed code and never the error text', async () => {
    const good = { v: 1, trace_id: 'trace-0004', do_name: 'o3', source: 'gmail', dedupe_key: 'k', received_at: 1, payload: {} };
    const cases: [string, string][] = [
      ['google 401: Request had invalid authentication credentials for someone@example.com', 'google_auth'],
      ['google token failed: invalid_grant', 'google_auth'],
      ['google 403: Insufficient Permission', 'google_forbidden'],
      ['google 429: Rate Limit Exceeded', 'google_rate'],
      ['google 503: backend error', 'google_unavailable'],
      ['invalid Gmail history response', 'provider_shape'],
      ['no mail access for this connection', 'no_mail_access'],
      ['ingress payload missing', 'spill_missing'],
      ['owner object cannot take ingress yet', 'owner_unavailable'],
      ['[\n  {\n    "code": "too_big",\n    "path": ["body", "subject"]', 'schema'],
      ['SQLITE_CONSTRAINT: UNIQUE constraint failed: inbox_facts.dedupe_key', 'storage'],
      ['no such table: inbox_search', 'storage'],
      ["Cannot read properties of undefined (reading 'labelIds')", 'code'],
      ['client.mailFactsPage is not a function', 'code'],
      ['Network connection lost.', 'network'],
      ['The operation was aborted due to timeout', 'network'],
      ['fetch failed', 'network'],
      ['something unexpected about a private subject line', 'other'],
    ];
    for (const [text, cause] of cases) {
      const lines: unknown[] = [];
      await consumeIngress({ messages: [message(good).m] }, async () => { throw new Error(text); }, line => lines.push(line), 5);
      expect(lines).toEqual([{ event: 'ingress_retry', trace_id: 'trace-0004', source: 'gmail', attempts: 1, cause, error_name: 'Error', do_name: 'o3' }]);
      expect(JSON.stringify(lines)).not.toContain('example.com');
    }
  });

  it('names the error class from a closed list', async () => {
    const good = { v: 1, trace_id: 'trace-0005', do_name: 'o4', source: 'gmail', dedupe_key: 'k', received_at: 1, payload: {} };
    class ProviderOops extends Error { override name = 'ProviderOops'; }
    const cases: [unknown, string][] = [[new TypeError('x'), 'TypeError'], [new RangeError('x'), 'RangeError'], [new SyntaxError('x'), 'SyntaxError'],
      [Object.assign(new Error('x'), { name: 'ZodError' }), 'ZodError'], [new DOMException('x', 'TimeoutError'), 'DOMException'], [new ProviderOops('x'), 'other'], ['a string', 'other']];
    for (const [thrown, name] of cases) {
      const lines: Record<string, unknown>[] = [];
      await consumeIngress({ messages: [message(good).m] }, async () => { throw thrown; }, line => lines.push(line), 5);
      expect(lines[0]?.error_name).toBe(name);
    }
  });
});
