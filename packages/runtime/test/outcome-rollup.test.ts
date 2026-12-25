import { describe, expect, it } from 'vitest';
import { md5Hex } from '../src/channels/md5';
import type { MessageOutcome } from '../src/output/message-outcomes';
import { outcomeRollup, outcomeWindowStart, RUN_DAYS_KEY, runTopics, type RunDay } from '../src/observability/outcome-rollup';
import type { OutcomeRow } from '../src/tasks/one-loop';

const NOW = Date.UTC(2026, 11, 24, 6), DAY = 86_400_000;
const run = (outcome: OutcomeRow['outcome'], fact_kinds: OutcomeRow['fact_kinds'] = {}): OutcomeRow => ({ trace: 'loop_1', job: 'beat:1', at: NOW, outcome, reason: null, facts: 0, fact_kinds });
const setup = (answer: () => Promise<unknown> = async () => 1, messages: readonly MessageOutcome[] = []) => {
  const kept = new Map<string, unknown>(), calls: { fn: string; message: string; rows: string }[] = [], errors: unknown[] = [];
  const rollup = outcomeRollup({
    kv: { get: <T>(key: string) => kept.get(key) as T | undefined, put: (key, value) => { kept.set(key, structuredClone(value)); } },
    call: async (fn, message, args) => { calls.push({ fn, message, rows: String(args.p_rows) }); return answer(); }, doName: 'do-a', messages: () => messages, onError: error => errors.push(error),
  });
  return { rollup, calls, errors, runs: () => kept.get(RUN_DAYS_KEY) as RunDay[] };
};

describe('what a run was about', () => {
  it('is read off the facts it was shown and the tools it ran', () => {
    expect(runTopics(run('silent', { mail: 2 }), [])).toBe('mail');
    expect(runTopics(run('silent', { mail: 1 }), ['get_health', 'query_calendar'])).toBe('calendar+health+mail');
    expect(runTopics(run('silent', { owner_message: 1 }), ['web_search', 'not_a_tool'])).toBe('');
  });
});

describe('the outcome days', () => {
  it('adds runs up by day, result and topic, and sends whole days under a signature over the exact rows', async () => {
    const { rollup, calls } = setup(undefined, [{ at: NOW - DAY, outcome: 'answered', unseen: false }, { at: NOW - DAY + 1, outcome: 'nothing', unseen: true }]);
    await rollup.settled(run('silent', { mail: 1 }), [], 0.02, NOW);
    await rollup.settled(run('act', { mail: 1 }), [], 0.03, NOW);
    await rollup.settled(run('speak'), ['get_health'], 0.1, NOW);
    await rollup.settled(run('held_quiet'), [], 0.01, NOW);
    const last = calls.at(-1)!, body = JSON.parse(last.rows);
    expect(last).toMatchObject({ fn: 'outcome_days_set', message: `outcome.days.do-a.${md5Hex(last.rows)}` });
    expect(body.runs).toEqual([
      { day: '2026-12-24', result: 'silent', topics: 'mail', runs: 2, usd: 0.05 }, { day: '2026-12-24', result: 'sent', topics: 'health', runs: 1, usd: 0.1 },
      { day: '2026-12-24', result: 'held', topics: '', runs: 1, usd: 0.01 }]);
    expect(body.messages).toEqual([{ day: '2026-12-23', sent: 2, answered: 1, opened: 0, nothing: 1, waiting: 0, unseen: 1 }]);
  });

  it('loses nothing when a send fails: the next one carries the whole day', async () => {
    let up = false;
    const { rollup, calls, errors } = setup(async () => { if (!up) throw new Error('down'); });
    await rollup.settled(run('silent'), [], 0.02, NOW);
    up = true;
    await rollup.settled(run('silent'), [], 0.02, NOW);
    expect(errors).toHaveLength(1);
    expect(JSON.parse(calls.at(-1)!.rows).runs).toEqual([{ day: '2026-12-24', result: 'silent', topics: '', runs: 2, usd: 0.04 }]);
  });

  it('keeps seven whole UTC days', async () => {
    const { rollup, runs } = setup();
    await rollup.settled(run('silent'), [], 0.02, NOW - 7 * DAY);
    await rollup.settled(run('silent'), [], 0.02, NOW - 6 * DAY);
    await rollup.settled(run('silent'), [], 0.02, NOW);
    expect(runs().map(entry => entry.day)).toEqual(['2026-12-18', '2026-12-24']);
    expect(outcomeWindowStart(NOW)).toBe(Date.UTC(2026, 11, 18));
  });
});
