import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { currentBaseline, setHealthBaseline } from '../src/memory/health-baselines';
import { applyOwnerKnowsEdit } from '../src/memory/owner-edits';
import { memoryHandlers } from '../src/tools/live/memory';

let sequence = 0;
const withStore = <T>(fn: (claims: ReturnType<typeof claimStore>) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`health-baselines-${sequence++}`)), (_instance, state) => fn(claimStore(state.storage.sql, work => state.storage.transactionSync(work))));
const AT = '2026-11-30T09:00:00.000Z', LATER = '2026-12-07T09:00:00.000Z';
const write = (text: string, extra: Partial<Parameters<typeof setHealthBaseline>[1]> = {}) =>
  ({ department: 'sleep', text, confidence: 'medium' as const, confidenceReason: 'Months of nights.', evidence: [{ ref: 'query_health:aggregate:sleep_duration:week', label: 'sleep by week' }], source: 'weekly pass', ...extra });

describe('a health department\'s standing baseline', () => {
  it('is one entry per department; a revision supersedes it and keeps the history, and the same words write nothing', () => withStore(claims => {
    const first = setHealthBaseline(claims, write('Sleeps longer on weekends; steady through the week.'), AT);
    expect(first).toMatchObject({ status: 'stored' });
    expect(setHealthBaseline(claims, write('Sleeps longer on weekends; steady through the week.'), AT)).toMatchObject({ status: 'unchanged' });
    const revised = setHealthBaseline(claims, write('Weeknights have shortened since October.', { confidence: 'high', confidenceReason: 'A clear trend over eight weeks.' }), LATER);
    expect(revised).toMatchObject({ status: 'revised' });
    const now = currentBaseline(claims, 'sleep')!;
    expect(now).toMatchObject({ text: 'Weeknights have shortened since October.', department: 'sleep', baseline: 1, area: 'body', kind: 'health', confidence: 'high' });
    expect(now.supersedes_id).toBe('id' in first ? first.id : -1);
    expect(claims.claims().filter(claim => claim.baseline === 1)).toHaveLength(1);
    // Another department has its own.
    expect(setHealthBaseline(claims, write('Calm evenings most weeks.', { department: 'mind_cognition' }), AT)).toMatchObject({ status: 'stored' });
    expect(currentBaseline(claims, 'mind_cognition')).toMatchObject({ area: 'mind' });
  }));

  it('the owner\'s correction stays the baseline, and Waldo\'s later read never replaces it', () => withStore(claims => {
    const first = setHealthBaseline(claims, write('Sleeps longer on weekends.'), AT);
    expect(applyOwnerKnowsEdit(claims, { action: 'correct', id: String('id' in first ? first.id : 0), claim: 'I sleep the same every night; weekends are travel.', request_id: 'r1' }, LATER)).toBe('applied');
    const owner = currentBaseline(claims, 'sleep')!;
    expect(owner).toMatchObject({ origin: 'owner', department: 'sleep', baseline: 1 });
    expect(setHealthBaseline(claims, write('Sleeps longer on weekends.'), LATER)).toEqual({ status: 'owner_holds', id: owner.id });
    expect(currentBaseline(claims, 'sleep')!.id).toBe(owner.id);
  }));

  it('refuses a reading, a department outside the closed set, and anything while the owner keeps no health in memory', () => withStore(claims => {
    expect(setHealthBaseline(claims, write('Resting heart rate sits at 52 bpm overnight.', { department: 'recovery_autonomic' }), AT)).toEqual({ status: 'refused', reason: 'reading' });
    expect(setHealthBaseline(claims, write('Steady.', { department: 'Sleep' }), AT)).toEqual({ status: 'refused', reason: 'department' });
    expect(setHealthBaseline({ ...claims, keepsHealth: () => false }, write('Steady.'), AT)).toEqual({ status: 'refused', reason: 'health_off' });
    expect(claims.claims()).toEqual([]);
  }));

  it('an owner\'s added health entry keeps the department they picked; Waldo\'s notes outside the set file none', () => withStore(claims => {
    expect(applyOwnerKnowsEdit(claims, { action: 'add', kind: 'health', claim: 'I nap after lunch on Fridays.', request_id: 'r2', department: 'sleep' }, AT)).toBe('applied');
    claims.add({ kind: 'health', text: 'Something else.', source: 'inferred', evidence: 'x', origin: 'agent', department: 'not-a-department' }, AT);
    expect(claims.claims().map(claim => [claim.text, claim.department ?? null, claim.baseline ?? null]).sort()).toEqual([
      ['I nap after lunch on Fridays.', 'sleep', null], ['Something else.', null, null]]);
  }));
});

describe('set_health_baseline, the tool', () => {
  const tool = (claims: ReturnType<typeof claimStore>) => memoryHandlers({ sql: undefined as never, store: claims, conversationRef: 'owner', hideHistory: async () => undefined, transaction: work => work(), now: () => new Date(AT) })
    .find(handler => handler.name === 'set_health_baseline')!;
  const args = { department: 'sleep', text: 'Steady through the week.', confidence: 'medium', confidence_reason: 'Months of nights.', evidence: [] };

  it('writes the baseline from a clean run, and refuses one that read outside content or a reading', () => withStore(async claims => {
    expect(await tool(claims).handle({ ...args }, { toolArgSourceTaint: 'external' } as never)).toMatchObject({ ok: false });
    expect(claims.claims()).toEqual([]);
    expect(await tool(claims).handle({ ...args, text: 'Resting heart rate sits at 52 bpm.' }, {} as never)).toMatchObject({ ok: false });
    expect(await tool(claims).handle({ ...args }, {} as never)).toMatchObject({ ok: true, data: { status: 'stored' } });
    expect(currentBaseline(claims, 'sleep')).toMatchObject({ text: 'Steady through the week.', origin: 'agent' });
  }));
});
