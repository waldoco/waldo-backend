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
const grant = (kinds: readonly ('mail' | 'calendar')[], account: string | null = 'Owner@Example.test') => ({ do_name: 'owner-do-1', account, kinds, connected_at: 1_764_000_000_000, trace_id: 'trace-connect-1' });
const harness = () => {
  const fake = workflowFake(), appended: InboxFactInput[] = [], logged: { ok: boolean; detail: string; code?: string; error?: string }[] = [], waited: number[] = [];
  return { ...fake, appended, logged, waited, deps: { workflow: fake.workflow as typeof fake.workflow | undefined, append: async (facts: readonly InboxFactInput[]) => { appended.push(...facts); }, log: (entry: { ok: boolean; detail: string; code?: string; error?: string }) => { logged.push(entry); }, wait: async (ms: number) => { waited.push(ms); } } };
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

  it('any other refusal is retried with backoff three times, then the kind finishes skipped and the failure is logged; the other kind still starts', async () => {
    const h = harness();
    let tries = 0;
    const failing = { async create(options: Readonly<{ id: string; params: BackfillParams }>) { if (options.params.kind === 'mail') { tries += 1; throw new Error('workflow unavailable'); } await h.workflow.create(options); } };
    await startBackfills({ ...h.deps, workflow: failing }, grant(['mail', 'calendar']));
    expect(tries).toBe(4);
    expect(h.waited).toEqual([2_000, 8_000, 30_000]);
    expect([...h.made.values()].map(params => params.kind)).toEqual(['calendar']);
    expect(h.logged).toEqual(expect.arrayContaining([expect.objectContaining({ ok: false, code: 'start_failed', error: 'workflow unavailable' }), expect.objectContaining({ ok: true, detail: 'calendar started' })]));
    expect(h.appended.map(fact => fact.body)).toEqual([{ kind: 'onboarding', source: 'mail', event: 'finished', outcome: 'skipped' }]);
  });

  it('a refusal that clears on a retry starts the kind and writes no finished fact', async () => {
    const h = harness();
    let tries = 0;
    const flaky = { async create(options: Readonly<{ id: string; params: BackfillParams }>) { tries += 1; if (tries < 3) throw new Error('workflow unavailable'); await h.workflow.create(options); } };
    await startBackfills({ ...h.deps, workflow: flaky }, grant(['mail']));
    expect(h.made.size).toBe(1);
    expect(h.appended.filter(fact => fact.body.kind === 'onboarding' && fact.body.source === 'mail')).toEqual([]);
  });

  it('a grant that reads one kind starts it and finishes the other skipped', async () => {
    const h = harness();
    await startBackfills(h.deps, grant(['calendar']));
    expect([...h.made.values()].map(params => params.kind)).toEqual(['calendar']);
    expect(h.appended.map(fact => fact.body)).toEqual([{ kind: 'onboarding', source: 'mail', event: 'finished', outcome: 'skipped' }]);
  });

  it('with no Workflows binding, or no address on the grant, nothing starts, both sources finish skipped and it is logged', async () => {
    for (const [workflow, account, code] of [[undefined, 'owner@example.test', 'no_binding'], ['binding', null, 'no_address']] as const) {
      const h = harness();
      await startBackfills({ ...h.deps, workflow: workflow === undefined ? undefined : h.workflow }, grant(['mail', 'calendar'], account));
      expect(h.made.size).toBe(0);
      expect(h.appended.map(fact => fact.body)).toEqual([
        { kind: 'onboarding', source: 'mail', event: 'finished', outcome: 'skipped' },
        { kind: 'onboarding', source: 'calendar', event: 'finished', outcome: 'skipped' },
      ]);
      expect(h.logged).toEqual([expect.objectContaining({ ok: false, code })]);
    }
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
