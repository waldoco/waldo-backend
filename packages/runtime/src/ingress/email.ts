import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';

// Inbound email to Waldo arrives through the existing Email Worker (index.ts email() -> receiveAgentMail). This maps one
// received message to an inbox fact so the brain sees it like any other mail; the body stays with the agent-mail store and
// is read by tool. The dedupe key is the RFC 5322 Message-ID, falling back to the trace id.
export const inboundEmailFact = (input: Readonly<{ handle: string; messageId: string | null; from: string; subject: string; firstLines: string; receivedAt: number; traceId: string }>): InboxFactInput => {
  const id = (input.messageId ?? '').replace(/[\r\n\0<>]/g, '').slice(0, 250) || input.traceId;
  return {
    dedupe_key: inboxDedupeKey.mail(input.handle, `inbound:${id}`), occurred_at: input.receivedAt, trace_id: input.traceId,
    body: { kind: 'mail', account: input.handle.toLowerCase().slice(0, 320), message_id: `inbound:${id}`.slice(0, 256), thread_id: `inbound:${id}`.slice(0, 256), history_id: '0', from: input.from.slice(0, 320), subject: input.subject.slice(0, 998), labels: ['WALDO_INBOUND'], first_lines: input.firstLines.slice(0, 500) },
  };
};
