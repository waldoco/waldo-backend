import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxFactBodySchema } from '@waldo/contracts';
import { keepApprovedCall, recordApprovedCall } from '../src/inbox/approved-call';
import { HEALTH_SPAN_MARKER, numericHealthIn } from '../src/scribe/sanitiser';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';

// Synthetic connected-app output only. What an approved call returned reaches the next run whole, marked as outside content.
const LONG = JSON.stringify({ rows: Array.from({ length: 400 }, (_, n) => ({ id: `row-${n}`, note: 'Synthetic fixture row text.' })) });

describe('the result of an approved connected-app call', () => {
  it('arrives at the next run whole, as outside content, once per approval', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approved-call-fact'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql, () => 5_000);
      const call = { approvalId: 'appr-1', server: 'Fixture CRM', tool: 'list_rows', state: 'done' as const, result: LONG, at: 4_000 };
      expect(recordApprovedCall(inbox, call).state).toBe('inserted');
      // A recovery that settles the same approval again does not add a second fact.
      expect(recordApprovedCall(inbox, call).state).toBe('duplicate');
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact).toMatchObject({ external: true, source: 'Fixture CRM', at: 4_000 });
      expect(fact!.summary).toContain(LONG);
      expect(fact!.summary.length).toBeGreaterThan(300);
      expect(fact!.summary).toMatch(/list_rows/);
    });
  });

  it('says a call the server answered with an error failed, with the error as outside content', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approved-call-failed'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      recordApprovedCall(inbox, { approvalId: 'appr-2', server: 'Fixture CRM', tool: 'add_row', state: 'failed', result: 'Row limit reached', at: 1 });
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact).toMatchObject({ external: true });
      expect(fact!.summary).toMatch(/failed/);
      expect(fact!.summary).toContain('Row limit reached');
    });
  });

  it('the fact schema takes a done or failed call and refuses anything else', () => {
    const body = { kind: 'approved_call', approval_id: 'appr-1', server: 'Fixture CRM', tool: 'list_rows', state: 'done', result: '{}' };
    expect(inboxFactBodySchema.safeParse(body).success).toBe(true);
    for (const bad of [{ state: 'unknown' }, { approval_id: '' }, { result: 3 }, { extra: true }])
      expect(inboxFactBodySchema.safeParse({ ...body, ...bad }).success).toBe(false);
  });

  it('an approved call keeps its whole result for the next run, keyed by the approval its intent names, and the receipt points to it', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approved-call-keep'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      const receipt = keepApprovedCall(inbox, { intentId: 'approval:appr-3:apply', server: 'Fixture CRM', tool: 'list_rows', state: 'done', result: JSON.parse(LONG), at: 2 });
      expect(receipt).toContain(`${LONG.length} characters`);
      expect(receipt).toContain('appr-3');
      expect(receipt).not.toContain('row-0');
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact).toMatchObject({ external: true });
      expect(fact!.summary).toContain(LONG);
    });
  });

  it('a stored result never holds a health reading: it is replaced in place and the rest is kept', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approved-call-reading'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      keepApprovedCall(inbox, { intentId: 'approval:appr-4:apply', server: 'Fixture Clinic', tool: 'get_visit', state: 'done', result: 'Visit booked for Tuesday. Resting HR 52 bpm at intake.', at: 3 });
      const [fact] = loopInboxPort(inbox).since(null, 10).facts;
      expect(fact!.summary).toContain('Visit booked for Tuesday');
      expect(fact!.summary).toContain(HEALTH_SPAN_MARKER);
      expect(numericHealthIn(fact!.summary)).toBe(false);
    });
  });

  it('a call whose intent names no approval keeps nothing', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('approved-call-no-approval'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      expect(keepApprovedCall(inbox, { intentId: 'manual:1', server: 'Fixture CRM', tool: 'list_rows', state: 'done', result: '{}', at: 1 })).toContain('2 characters');
      expect(loopInboxPort(inbox).since(null, 10).facts).toHaveLength(0);
    });
  });
});
