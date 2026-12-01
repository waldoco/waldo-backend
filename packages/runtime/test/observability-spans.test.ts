import { describe, expect, it } from 'vitest';
import { turnEventSchema, turnTelemetryFreeOfText, type InboxFactInput } from '@waldo/contracts';
import type { FinalRecord } from '../src/channels/telegram-final-outbox';
import { ingressSpan, outboxSpan } from '../src/observability/spans';
import { otlpTurnExporter } from '../src/observability/otlp-turns';

// Synthetic text only. The spans name what happened by closed lists, counts, timings and ids; never the words.
const SECRET = 'CANARY-TEXT resting heart rate 52';
const record = (over: Partial<FinalRecord>): FinalRecord => ({
  id: 'fin-1', trace: 'run:abc', payload: { text: SECRET } as never, digest: 'd', ownerSubject: 'subj', doName: 'owner-1', status: 'delivered',
  dueAt: 1_000, createdAt: 1_000, attempts: 1, deliveredAt: 4_000, ...over,
}) as FinalRecord;
const fact: InboxFactInput = { dedupe_key: 'mail:owner@example.test:m1', occurred_at: 2_000, trace_id: 'wa-wamid.1',
  body: { kind: 'mail', account: 'owner@example.test', message_id: 'm1', thread_id: 't1', history_id: '1', from: 'Riya <riya@example.test>', subject: SECRET, first_lines: SECRET, labels: ['INBOX'] } } as InboxFactInput;

describe('the outbox span', () => {
  it('a whole delivery: timing from queue to delivery, the surface, and the run it came from', () => {
    const span = outboxSpan(record({ parts: [{}, {}] as never }), 'whatsapp', 9_000)!;
    expect(span).toEqual({ trace: 'outbox:fin-1', hop: 'outbox', ms: 3_000, ok: true, delivery: 'delivered', parts: 2, parts_reached: 2, surface: 'whatsapp', arrival_reported: false, source_trace: 'run:abc' });
    expect(turnEventSchema.parse(span)).toEqual(span);
  });

  it('a part-way send is partly_delivered with its reason as the code; a whole refusal is failed', () => {
    const part = outboxSpan(record({ status: 'blocked', reason: 'provider_failed', parts: [{}, {}] as never, arrivalBy: 5_000, arrived: [true, false], deliveredAt: undefined }), 'whatsapp', 9_000)!;
    expect(part).toMatchObject({ ok: false, delivery: 'partly_delivered', parts: 2, parts_reached: 1, arrival_reported: true, code: 'provider_failed', ms: 8_000 });
    const whole = outboxSpan(record({ status: 'blocked', reason: 'provider_failed', failure: 'whatsapp_payment_required', arrivalBy: 5_000, deliveredParts: 1, deliveredAt: undefined }), 'whatsapp', 9_000)!;
    expect(whole).toMatchObject({ delivery: 'failed', parts_reached: 0, code: 'whatsapp_payment_required' });
  });

  it('a record still on its way has no span, and nothing the message said reaches one', () => {
    expect(outboxSpan(record({ status: 'pending', deliveredAt: undefined }), 'app', 9_000)).toBeNull();
    const span = outboxSpan(record({}), 'app', 9_000)!;
    expect(JSON.stringify(span)).not.toContain('CANARY');
    expect(turnTelemetryFreeOfText(span)).toEqual(span);
  });
});

describe('the ingress span', () => {
  it('names the fact kind, whether it was a duplicate, and how long after it happened it landed; never the content', () => {
    const span = ingressSpan(fact, { state: 'inserted', seq: 7 }, 5_000);
    expect(span).toEqual({ trace: 'ingress:7', hop: 'ingress', ms: 0, ok: true, fact_kind: 'mail', duplicate: false, lag_ms: 3_000, source_trace: 'wa-wamid.1' });
    expect(JSON.stringify(span)).not.toMatch(/CANARY|riya|owner@/);
    expect(turnEventSchema.parse(span)).toEqual(span);
    expect(ingressSpan(fact, { state: 'duplicate', seq: 7 }, 5_000)).toMatchObject({ duplicate: true });
  });

  it('a trace id that is not a plain id is left off, and a fact from the future has no negative lag', () => {
    const span = ingressSpan({ ...fact, trace_id: 'has space', occurred_at: 9_000 }, { state: 'inserted', seq: 8 }, 5_000);
    expect(span).not.toHaveProperty('source_trace');
    expect(span.lag_ms).toBe(0);
  });
});

describe('exporting them', () => {
  it('each is its own single-span trace, its fields as attributes, with text capture off', async () => {
    const posted: { resourceSpans: [{ scopeSpans: [{ spans: { name: string; attributes: { key: string; value: { stringValue?: string } }[] }[] }] }] }[] = [];
    const exporter = otlpTurnExporter({ endpoint: 'https://otlp.invalid/v1/traces', headers: {} },
      { environment: 'staging', release: 'abc1234', channel: 'app', userId: 'owner-1', sessionId: 'owner-1', captureText: false },
      async (_url, init) => { posted.push(JSON.parse(init.body as string)); return new Response(null, { status: 200 }); });
    await exporter(ingressSpan(fact, { state: 'inserted', seq: 7 }, 5_000));
    await exporter(outboxSpan(record({}), 'app', 9_000)!);
    expect(posted).toHaveLength(2);
    const [ingress, outbox] = posted.map(body => body.resourceSpans[0].scopeSpans[0].spans);
    const attrs = (spans: typeof ingress) => Object.fromEntries(spans![0]!.attributes.map(a => [a.key, a.value.stringValue]));
    expect(ingress!.map(span => span.name)).toEqual(['app.ingress']);
    expect(attrs(ingress!)).toMatchObject({ 'langfuse.observation.metadata.fact_kind': 'mail', 'langfuse.observation.metadata.duplicate': 'false', 'langfuse.observation.metadata.lag_ms': '3000', 'langfuse.observation.metadata.source_trace': 'wa-wamid.1' });
    expect(outbox!.map(span => span.name)).toEqual(['app.outbox']);
    expect(attrs(outbox!)).toMatchObject({ 'langfuse.observation.metadata.delivery': 'delivered', 'langfuse.observation.metadata.surface': 'app', 'langfuse.observation.metadata.parts': '1' });
    expect(JSON.stringify(posted)).not.toContain('CANARY');
  });
});
