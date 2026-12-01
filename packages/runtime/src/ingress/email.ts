import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';

// Mail to the owner's Waldo address reaches the loop as a pointer: who sent it, when, and the handed-over inbox row the run
// reads with read_thread (thread_id "inbound:<row>"), never its subject or words. The sender is taken from the From line,
// which anyone can write. One fact per inbox row, so a redelivery is a duplicate.
export const inboundEmailFact = (input: Readonly<{ handle: string; rowId: string; from: string; admittedAt: number }>): InboxFactInput => {
  const id = `inbound:${input.rowId}`.slice(0, 256);
  return {
    dedupe_key: inboxDedupeKey.mail(input.handle, id), occurred_at: input.admittedAt,
    body: { kind: 'mail', account: input.handle.toLowerCase().slice(0, 320), message_id: id, thread_id: id, history_id: '0', from: input.from.slice(0, 320), subject: '', labels: [INBOUND_LABEL], first_lines: '' },
  };
};
export const INBOUND_LABEL = 'WALDO_INBOUND';
