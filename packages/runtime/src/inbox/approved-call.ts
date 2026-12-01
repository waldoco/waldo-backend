import { inboxDedupeKey } from '@waldo/contracts';
import { HEALTH_SPAN_MARKER, withoutReadingsBeyondOwner } from '../scribe/sanitiser';
import type { AppendResult, InboxPort } from './store';

export type ApprovedCall = Readonly<{ approvalId: string; server: string; tool: string; state: 'done' | 'failed'; result: string; at: number }>;

// Called once the approval has settled (done, or the server answered with its own error), never on an unknown or not-run
// outcome. Keyed by the approval, so a recovery that settles it again adds nothing.
export const recordApprovedCall = (inbox: Pick<InboxPort, 'append'>, call: ApprovedCall): AppendResult => inbox.append({
  dedupe_key: inboxDedupeKey.approvedCall(call.approvalId), occurred_at: call.at,
  body: { kind: 'approved_call', approval_id: call.approvalId, server: call.server.slice(0, 200), tool: call.tool.slice(0, 200), state: call.state, result: call.result },
});

// The row bound of the fact's result (contracts/inbox/facts.ts); a longer result says how much of it was kept.
const ROW_CHARS = 1_000_000;
// What an approved call returned, kept whole as an outside fact the next run reads, and the receipt line that points to it.
// The approval is the one the call's intent names (`approval:<id>:apply`). A stored fact never holds a health reading: each
// is replaced in place, and a result the floor still finds one in is not kept (fence: health readings kept out of long-term memory).
export const keepApprovedCall = (inbox: Pick<InboxPort, 'append'>, call: Readonly<{ intentId: string; server: string; tool: string; state: 'done' | 'failed'; result: unknown; at: number }>): string => {
  const whole = typeof call.result === 'string' ? call.result : JSON.stringify(call.result) ?? '';
  const approvalId = /^approval:(.+):apply$/.exec(call.intentId)?.[1];
  if (approvalId === undefined) return `Result (external content): ${whole.length} characters.`;
  const clean = withoutReadingsBeyondOwner(whole, undefined, HEALTH_SPAN_MARKER) ?? '[The result carried a health reading, so it is not kept; run the call again to read it.]';
  const result = clean.length <= ROW_CHARS ? clean : `${clean.slice(0, ROW_CHARS - 120)}\n[first ${ROW_CHARS - 120} of ${clean.length} characters kept]`; // fence: schema (the fact row's bound)
  recordApprovedCall(inbox, { approvalId, server: call.server, tool: call.tool, state: call.state, result, at: call.at });
  return `Result (external content): ${whole.length} characters, kept for the next run as the approved_call fact for ${approvalId}.`;
};
