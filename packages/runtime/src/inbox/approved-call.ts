import { inboxDedupeKey } from '@waldo/contracts';
import type { AppendResult, InboxPort } from './store';

export type ApprovedCall = Readonly<{ approvalId: string; server: string; tool: string; state: 'done' | 'failed'; result: string; at: number }>;

// Called once the approval has settled (done, or the server answered with its own error), never on an unknown or not-run
// outcome. Keyed by the approval, so a recovery that settles it again adds nothing.
export const recordApprovedCall = (inbox: Pick<InboxPort, 'append'>, call: ApprovedCall): AppendResult => inbox.append({
  dedupe_key: inboxDedupeKey.approvedCall(call.approvalId), occurred_at: call.at,
  body: { kind: 'approved_call', approval_id: call.approvalId, server: call.server.slice(0, 200), tool: call.tool.slice(0, 200), state: call.state, result: call.result },
});
