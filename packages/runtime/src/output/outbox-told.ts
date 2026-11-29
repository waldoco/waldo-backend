import type { FinalRecord } from '../channels/telegram-final-outbox';
import type { ToldSurface, WaldoEntry } from './told-today';

// The told-today entry for an outbox record that ended delivered: its words as sent and the provider ids each part got, so a
// reaction naming one of them finds this message. Only delivered records are told; a blocked or uncertain one was not.
export const toldFromDelivered = (record: FinalRecord, surface: ToldSurface | null, runId?: string): WaldoEntry | null => {
  if (record.status !== 'delivered') return null;
  const text = record.parts?.length ? record.parts.map(part => part.text).join('\n') : record.payload.text;
  if (!text.trim()) return null;
  const providerIds = [...(record.providerMessageIds ?? []).filter((id): id is string => typeof id === 'string'),
    ...(record.messageId !== undefined ? [String(record.messageId)] : [])];
  return { id: `outbox:${record.id}`, at: record.deliveredAt ?? record.createdAt, surface, kind: 'said', text, providerIds, ...(runId ? { runId } : {}) };
};
