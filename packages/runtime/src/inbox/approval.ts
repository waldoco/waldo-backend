import { inboxDedupeKey, type APPROVAL_FACT_STATES } from '@waldo/contracts';
import type { AppendResult, InboxPort } from './store';

type ApprovalFactState = (typeof APPROVAL_FACT_STATES)[number];
export type ApprovalInbox = Pick<InboxPort, 'append'>;
export type ApprovalCard = Readonly<{ id: string; kind: string; status: string; summary: string; origin_run_ref: string | null; outside: boolean }>;

// The desk statuses the next run should hear, by the state it hears. A card still waiting on the owner says nothing new, and
// one Waldo withdrew itself was Waldo's own act. An effect whose outcome is not known is unknown, never not done.
const STATE_OF: Readonly<Record<string, ApprovalFactState>> = {
  running: 'approved', changing: 'edit_requested', skipped: 'skipped', expired: 'expired', done: 'done',
  failed: 'not_done', rejected: 'not_done', stale: 'not_done', uncertain: 'outcome_unknown', unverified: 'outcome_unknown', undone: 'undone',
};
export const approvalFactState = (status: string): ApprovalFactState | null => STATE_OF[status] ?? null;

// The owner's decision is heard at once; an expiry or an effect's end waits for the inbox's merge window like any other fact.
const DECISIONS: ReadonlySet<ApprovalFactState> = new Set(['approved', 'edit_requested', 'skipped']);
export const approvalArmsNow = (status: string): boolean => { const state = approvalFactState(status); return state !== null && DECISIONS.has(state); };

// Keyed by the card and its state, so writing it again after the same status (a recovery, a second write path) adds nothing.
export const recordApproval = (inbox: ApprovalInbox, card: ApprovalCard, at: number): AppendResult | null => {
  const state = approvalFactState(card.status);
  if (!state) return null;
  return inbox.append({
    dedupe_key: inboxDedupeKey.approval(card.id, state), occurred_at: at,
    body: { kind: 'approval', approval_id: card.id, card: card.kind.slice(0, 64), state, summary: card.summary.slice(0, 200), // fence: schema (the fact's own bounds; the card keeps its whole line)
      ...(card.origin_run_ref ? { run_ref: card.origin_run_ref } : {}), ...(card.outside ? { external: true as const } : {}) },
  });
};
