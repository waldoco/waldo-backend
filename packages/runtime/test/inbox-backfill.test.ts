import { describe, expect, it } from 'vitest';
import type { InboxFactInput } from '@waldo/contracts';
import { backfillInstanceId, runBackfill, type BackfillStep } from '../src/inbox/backfill';

const DAY = 86_400_000;
const params = { do_name: 'owner-1', account: 'Owner@Example.com', kind: 'mail' as const, connected_at: 100 * DAY, trace_id: 'trace-backfill' };
const replayingStep = (): BackfillStep & { names: string[] } => {
  const done = new Map<string, unknown>(), names: string[] = [];
  return { names, async do<T>(name: string, run: () => Promise<T>) { names.push(name); if (!done.has(name)) done.set(name, await run()); return done.get(name) as T; } };
};

describe('backfill', () => {
  it('derives one stable, bounded instance id per owner, account and kind', async () => {
    const a = await backfillInstanceId(params), b = await backfillInstanceId({ ...params, account: 'owner@example.com' });
    expect(a).toBe(b);
    expect(a.length).toBeLessThanOrEqual(100);
    expect(a).toMatch(/^backfill-mail-v1-[0-9a-f]{32}$/);
    expect(await backfillInstanceId({ ...params, kind: 'calendar' })).not.toBe(a);
  });

  it('reads 30 days of mail page by page as facts, and a replayed run adds nothing', async () => {
    const queries: string[] = [], delivered: InboxFactInput[][] = [];
    const seen = new Set<string>();
    const mail = (id: string) => ({ id, thread_id: `t-${id}`, from: 'a@example.com', subject: id, snippet: 'hello', at: '2026-11-20T00:00:00Z' });
    const deps = {
      mailPage: async (query: string, _limit: number, token?: string) => { queries.push(query); return token ? { items: [mail('m3')], next: null } : { items: [mail('m1'), mail('m2')], next: 'p2' }; },
      calendarPage: async () => ({ items: [], next: null }),
      deliver: async (_do: string, facts: readonly InboxFactInput[]) => { delivered.push([...facts]); let n = 0; for (const f of facts) if (!seen.has(f.dedupe_key)) { seen.add(f.dedupe_key); n += 1; } return n; },
    };
    const step = replayingStep();
    expect(await runBackfill(params, step, deps)).toEqual({ pages: 2, delivered: 3, complete: true });
    expect(queries[0]).toBe(`after:${Math.floor(70 * DAY / 1000)} -in:spam -in:trash`);
    expect(delivered.flat().map(f => f.dedupe_key)).toEqual(['mail:owner@example.com:m1', 'mail:owner@example.com:m2', 'onboarding:mail:owner@example.com:0', 'mail:owner@example.com:m3', 'onboarding:mail:owner@example.com:1', 'onboarding:mail:finished:owner@example.com']);
    expect(delivered.at(-1)![0]!.body).toEqual({ kind: 'onboarding', source: 'mail', event: 'finished', outcome: 'done', count: 3 });
    expect(await runBackfill(params, step, deps)).toEqual({ pages: 2, delivered: 3, complete: true });
    expect(delivered).toHaveLength(5);
    expect(await runBackfill(params, replayingStep(), deps)).toEqual({ pages: 2, delivered: 0, complete: true });
  });

  it('reads calendar events as calendar facts keyed on event and etag', async () => {
    const delivered: InboxFactInput[] = [], windows: [number, number][] = [];
    const deps = {
      mailPage: async () => ({ items: [], next: null }),
      calendarPage: async (from: number, to: number) => { windows.push([from, to]); return { items: [{ calendar_id: 'primary', event_id: 'e1', etag: '"3"', title: 'Physio', starts_at: '2026-11-21T10:00:00Z', ends_at: '2026-11-21T11:00:00Z', cancelled: false }], next: null }; },
      deliver: async (_do: string, facts: readonly InboxFactInput[]) => { delivered.push(...facts); return facts.length; },
    };
    await runBackfill({ ...params, kind: 'calendar' }, replayingStep(), deps);
    expect(windows).toEqual([[85 * DAY, 465 * DAY]]);
    expect(delivered.filter(f => f.body.kind === 'calendar')).toMatchObject([{ dedupe_key: 'calendar:owner@example.com:primary:e1:"3"', body: { kind: 'calendar', change: 'created', title: 'Physio' } }]);
  });
});
