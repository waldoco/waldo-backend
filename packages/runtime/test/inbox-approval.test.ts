import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxFactBodySchema } from '@waldo/contracts';
import { approvalFactState, recordApproval, type ApprovalCard } from '../src/inbox/approval';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';

// Synthetic cards only. A card's change of state reaches the next run as one fact per state, tagged with the run that raised it,
// so the run hears what the owner decided (or that the card expired) without listing approvals.
const card = (over: Partial<ApprovalCard> = {}): ApprovalCard => ({ id: 'a-1', kind: 'email_send', status: 'running', summary: 'Reply to the fixture thread', origin_run_ref: 'run-7', outside: false, ...over });

describe('the approval fact', () => {
  it('maps each desk status the run should hear to one state, and leaves out the ones it should not', () => {
    expect(approvalFactState('running')).toBe('approved');
    expect(approvalFactState('changing')).toBe('edit_requested');
    expect(approvalFactState('skipped')).toBe('skipped');
    expect(approvalFactState('expired')).toBe('expired');
    expect(approvalFactState('done')).toBe('done');
    for (const status of ['failed', 'rejected', 'stale'] as const) expect(approvalFactState(status), status).toBe('not_done');
    // An effect whose outcome is not known is said to be unknown, never not done.
    for (const status of ['uncertain', 'unverified'] as const) expect(approvalFactState(status), status).toBe('outcome_unknown');
    expect(approvalFactState('undone')).toBe('undone');
    // Still waiting on the owner, or withdrawn by Waldo itself: nothing for the run to hear.
    for (const status of ['card_unconfirmed', 'open', 'review_only', 'withdrawn'] as const) expect(approvalFactState(status), status).toBeNull();
  });

  it('writes one fact per state, tagged with the run that raised the card, and a replay writes nothing', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approval-fact'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql, () => 5_000);
      expect(recordApproval(inbox, card(), 4_000)?.state).toBe('inserted');
      expect(recordApproval(inbox, card(), 4_100)?.state).toBe('duplicate');
      expect(recordApproval(inbox, card({ status: 'done' }), 4_200)?.state).toBe('inserted');
      expect(recordApproval(inbox, card({ status: 'open' }), 4_300)).toBeNull();
      const facts = loopInboxPort(inbox).since(null, 10).facts;
      expect(facts.map(fact => fact.summary)).toEqual([
        expect.stringMatching(/approved/),
        expect.stringMatching(/done/),
      ]);
      expect(facts[0]).toMatchObject({ kind: 'other', source: 'approvals', at: 4_000 });
      expect(facts[0]!.external).toBeUndefined();
      expect(facts[0]!.summary).toContain('Reply to the fixture thread');
      expect(facts[0]!.summary).toContain('run-7');
    });
  });

  it('marks a card built from outside words as outside content', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approval-fact-outside'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      recordApproval(inbox, card({ kind: 'tainted_action', status: 'expired', outside: true }), 1);
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact).toMatchObject({ external: true });
      expect(fact!.summary).toMatch(/expired/);
    });
  });

  it('a card with no run on record still says what happened', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approval-fact-no-run'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      recordApproval(inbox, card({ status: 'skipped', origin_run_ref: null }), 1);
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact!.summary).toMatch(/skipped/);
      expect(fact!.summary).not.toMatch(/run /);
    });
  });

  it('the fact schema takes each state and refuses anything else', () => {
    const body = { kind: 'approval', approval_id: 'a-1', card: 'email_send', state: 'approved', summary: 'Reply', run_ref: 'run-7' };
    expect(inboxFactBodySchema.safeParse(body).success).toBe(true);
    const { run_ref: _, ...noRun } = body;
    expect(inboxFactBodySchema.safeParse(noRun).success).toBe(true);
    expect(inboxFactBodySchema.safeParse({ ...body, external: true }).success).toBe(true);
    for (const bad of [{ state: 'open' }, { approval_id: '' }, { summary: 'x'.repeat(201) }, { extra: true }, { external: false }])
      expect(inboxFactBodySchema.safeParse({ ...body, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });
});
