import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxFactBodySchema } from '@waldo/contracts';
import { recordApprovedCall } from '../src/inbox/approved-call';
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
});
