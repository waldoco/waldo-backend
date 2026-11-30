import { turnIdentifierSchema, type InboxFactInput, type TurnEvent } from '@waldo/contracts';
import type { SendSurface } from '../channels/send-outcomes';
import type { FinalRecord } from '../channels/telegram-final-outbox';
import type { AppendResult } from '../inbox/store';
import { partsReached } from '../output/outbox-told';

// The outbox and ingress spans for root-cause work, carried on the turn log and its OTLP export like every other hop. Each is its
// own one-span trace, joined to the run or webhook it came from by source_trace. They hold closed lists, counts, timings and
// ids: never a message's words, a fact's content, a health value or a credential.
const sourceTrace = (trace: string | null | undefined) => (trace && turnIdentifierSchema.safeParse(trace).success ? { source_trace: trace } : {});

// One per outbox record that ended; null while it is still on its way.
export const outboxSpan = (record: FinalRecord, surface: SendSurface | null, now: number): TurnEvent | null => {
  const reached = partsReached(record).length;
  const delivery = record.status === 'delivered' ? 'delivered'
    : record.status === 'blocked' ? (reached ? 'partly_delivered' : 'failed')
      : record.status === 'quarantined' ? (reached ? 'partly_delivered' : 'unknown') : null;
  if (!delivery) return null;
  const code = delivery === 'delivered' ? undefined : delivery === 'partly_delivered' ? record.reason : record.failure ?? record.reason;
  return {
    trace: `outbox:${record.id}`, hop: 'outbox', ms: Math.max(0, (record.deliveredAt ?? now) - record.createdAt), ok: delivery === 'delivered',
    ...(code ? { code } : {}), delivery, parts: record.parts?.length || 1, parts_reached: reached, ...(surface ? { surface } : {}),
    arrival_reported: record.arrivalBy !== undefined, ...sourceTrace(record.trace),
  };
};

// One per fact appended to the owner's inbox, a duplicate included (a redelivered webhook shows as one).
export const ingressSpan = (input: InboxFactInput, result: AppendResult, now: number): TurnEvent => ({
  trace: `ingress:${result.seq}`, hop: 'ingress', ms: 0, ok: true,
  fact_kind: input.body.kind, duplicate: result.state === 'duplicate', lag_ms: Math.max(0, now - input.occurred_at), ...sourceTrace(input.trace_id),
});
