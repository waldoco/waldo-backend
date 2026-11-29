import type { FinalRecord } from '../channels/telegram-final-outbox';
import type { ToldSurface, WaldoEntry } from './told-today';

// The parts of a record that reached the owner, by index. A surface that reports arrival (iMessage) counts the parts it
// reported arriving; any other counts the parts it took. A record that ended delivered has all of them.
export const partsReached = (record: Pick<FinalRecord, 'status' | 'parts' | 'arrived' | 'deliveredParts'>): readonly number[] => {
  const indexes = [...Array(record.parts?.length || 1).keys()];
  if (record.status === 'delivered') return indexes;
  if (record.arrived?.length) return indexes.filter(index => record.arrived![index] === true);
  return indexes.filter(index => index < (record.deliveredParts ?? 0));
};
export const PARTLY_SENT = 'only this part reached the owner; the rest of the message did not';

// The told-today entry for an outbox record that settled: the words that reached the owner as sent, and the provider ids those
// parts got, so a reaction naming one of them finds this message. A record that ended blocked or uncertain after part of it
// reached the owner is told as that part, marked partly sent; one that reached them with nothing is not told.
export const toldFromSettled = (record: FinalRecord, surface: ToldSurface | null, runId?: string): WaldoEntry | null => {
  if (record.status !== 'delivered' && record.status !== 'blocked' && record.status !== 'quarantined') return null;
  const whole = record.status === 'delivered';
  const texts = record.parts?.length ? record.parts.map(part => part.text) : [record.payload.text];
  const reached = partsReached(record);
  const text = reached.map(index => texts[index]).join('\n');
  if (!text.trim()) return null;
  const ids = record.providerMessageIds ?? [];
  const providerIds = [...(whole ? ids : reached.map(index => ids[index])).filter((id): id is string => typeof id === 'string'),
    ...(whole && record.messageId !== undefined ? [String(record.messageId)] : [])];
  return { id: `outbox:${record.id}`, at: record.deliveredAt ?? record.createdAt, surface, kind: 'said', text, providerIds,
    ...(whole ? {} : { reason: PARTLY_SENT }), ...(runId ? { runId } : {}) };
};
