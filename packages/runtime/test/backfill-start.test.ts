import type { InboxFactInput } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { backfillInstanceId, startBackfills, type BackfillParams } from '../src/inbox/backfill';

// The first-connect backfill start on a newly connected Google account. The Workflows binding is a fake that refuses a
// second instance with the same id, as Workflows does. Every address is synthetic.
const workflowFake = () => {
  const made = new Map<string, BackfillParams>();
  return { made, workflow: { async create(options: Readonly<{ id: string; params: BackfillParams }>) {
    if (made.has(options.id)) throw new Error('instance.already_exists');
    made.set(options.id, options.params);
  } } };
};
const grant = (kinds: readonly ('mail' | 'calendar')[]) => ({ do_name: 'owner-do-1', account: 'Owner@Example.test', kinds, connected_at: 1_764_000_000_000, trace_id: 'trace-connect-1' });
const harness = () => {
  const fake = workflowFake(), appended: InboxFactInput[] = [], logged: { ok: boolean; detail: string; error?: string }[] = [];
  return { ...fake, appended, logged, deps: { workflow: fake.workflow, append: async (facts: readonly InboxFactInput[]) => { appended.push(...facts); }, log: (entry: { ok: boolean; detail: string; error?: string }) => { logged.push(entry); } } };
};

describe('starting the first-connect backfill', () => {
  it('starts one instance per kind the grant reads, under the stable id for owner, account and kind', async () => {
    const h = harness();
    await startBackfills(h.deps, grant(['mail', 'calendar']));
    expect([...h.made.keys()].sort()).toEqual([
      await backfillInstanceId({ do_name: 'owner-do-1', account: 'owner@example.test', kind: 'calendar' }),
      await backfillInstanceId({ do_name: 'owner-do-1', account: 'owner@example.test', kind: 'mail' }),
    ].sort());
    expect([...h.made.values()].map(params => [params.kind, params.account])).toEqual(expect.arrayContaining([['mail', 'owner@example.test'], ['calendar', 'owner@example.test']]));
    expect(h.appended).toEqual([]);
  });

  it('a second connect of the same account starts nothing new and is not a failure', async () => {
    const h = harness();
    await startBackfills(h.deps, grant(['mail']));
    await startBackfills(h.deps, { ...grant(['mail']), trace_id: 'trace-connect-2' });
    expect(h.made.size).toBe(1);
    expect(h.logged.map(entry => [entry.ok, entry.detail])).toEqual([[true, 'mail started'], [true, 'mail already started']]);
  });

  it('any other refusal is logged as a failure with its error, and the other kind still starts', async () => {
    const h = harness();
    const failing = { async create(options: Readonly<{ id: string; params: BackfillParams }>) { if (options.params.kind === 'mail') throw new Error('workflow unavailable'); await h.workflow.create(options); } };
    await startBackfills({ ...h.deps, workflow: failing }, grant(['mail', 'calendar']));
    expect(h.made.size).toBe(1);
    expect(h.logged).toEqual(expect.arrayContaining([expect.objectContaining({ ok: false, detail: 'mail failed', error: 'workflow unavailable' }), expect.objectContaining({ ok: true, detail: 'calendar started' })]));
  });

  it('a grant that reads neither mail nor calendar finishes both sources at once as skipped, and starts nothing', async () => {
    const h = harness();
    await startBackfills(h.deps, grant([]));
    expect(h.made.size).toBe(0);
    expect(h.appended.map(fact => fact.body)).toEqual([
      { kind: 'onboarding', source: 'mail', event: 'finished', outcome: 'skipped' },
      { kind: 'onboarding', source: 'calendar', event: 'finished', outcome: 'skipped' },
    ]);
  });
});
