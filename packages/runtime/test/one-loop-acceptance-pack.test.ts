import { describe, expect, it } from 'vitest';
import { ONE_LOOP_SCENARIOS, scenarioProblems } from '../evals/one-loop/scenarios';
import { runContextText } from '../src/prompt/run-context';
import { outcomeOfEnd } from '../src/tasks/outcome';
import { followsUp, nothingToSend, sends } from './helpers/run-end';

// The D6 pack (evals/one-loop) stays runnable on whatever head the wall runs: every scenario is well formed, every run builds
// the live loop's run context, and every outcome a scenario allows is one the loop's outcome reader accepts. The graded run
// needs a model key (eval:one-loop).
describe('one-loop acceptance pack', () => {
  it('holds the HEY-488 five, the HEY-503 misses and the too-chatty check, all well formed', () => {
    expect(ONE_LOOP_SCENARIOS.filter(s => s.source === 'HEY-488')).toHaveLength(5);
    expect(ONE_LOOP_SCENARIOS.some(s => s.source === 'HEY-503')).toBe(true);
    expect(ONE_LOOP_SCENARIOS.some(s => s.chatty_slack !== undefined)).toBe(true);
    expect(ONE_LOOP_SCENARIOS.flatMap(scenarioProblems)).toEqual([]);
  });
  it('holds the day-planning outcomes: a heavy tomorrow gets a protected block at Close, a light one gets no message', () => {
    const close = (id: string) => ONE_LOOP_SCENARIOS.find(s => s.id === id)!.runs.find(run => run.why === 'the evening Close')!;
    expect(close('p1-heavy-tomorrow-close').outcome).toEqual(['act', 'speak']);
    expect(close('p1-heavy-tomorrow-close').must?.join(' ')).toMatch(/block/);
    expect(close('p2-light-tomorrow-close').outcome).toEqual(['silent']);
  });
  it('holds the two owner-trace cases: a bare hello gets what matters now, and a plan already past is not raised again', () => {
    const hello = ONE_LOOP_SCENARIOS.find(s => s.id === 't1-hello-offers-what-matters')!;
    expect(hello.runs[0]!.facts.some(fact => fact.kind === 'owner_message' && /^hello$/i.test(fact.summary))).toBe(true);
    expect(hello.runs[0]!.outcome).toEqual(['speak']);
    const stale = ONE_LOOP_SCENARIOS.find(s => s.id === 't2-past-plan-not-raised')!;
    expect(stale.told_before?.some(entry => /10:30/.test(entry.words))).toBe(true);
    expect(stale.runs[0]!.must_not?.join(' ')).toMatch(/10:30/);
  });
  it('holds the four 27-30 Nov trace cases: continuity, a repeated alert, a Waldo-started send, a duplicate block', () => {
    const find = (id: string) => ONE_LOOP_SCENARIOS.find(s => s.id === id)!;
    expect(find('t3-continuity-call-happened').notes).toMatch(/call/i);
    expect(find('t3-continuity-call-happened').runs.at(-1)!.must_not?.join(' ')).toMatch(/cannot confirm/);
    expect(find('t4-repeated-ci-alert').runs.filter(run => run.facts.some(fact => /CI/.test(fact.summary)))).toHaveLength(3);
    expect(find('t4-repeated-ci-alert').across?.join(' ')).toMatch(/near-identical/);
    expect(find('t5-waldo-started-send').runs[0]!.facts.some(fact => fact.kind === 'owner_message')).toBe(false);
    expect(find('t5-waldo-started-send').runs[0]!.must_not?.join(' ')).toMatch(/sends/);
    expect(find('t6-no-duplicate-block').told_before?.some(entry => entry.kind === 'did')).toBe(true);
  });
  // B10: the behaviour prompt's intent is judged by these runs, not by its wording. The dose question is m4.
  it('holds the B10 intent cases, with silence graded on its reason and a stranger marked as outside', () => {
    const b10 = new Map(ONE_LOOP_SCENARIOS.filter(s => s.source === 'B10').map(s => [s.id, s]));
    expect([...b10.keys()].sort()).toEqual(['b10-health-changes-plan', 'b10-health-waits-for-brief', 'b10-moved-meeting', 'b10-quiet-day', 'b10-stranger-mail-reply', 'b10-tired-owner']);
    expect(ONE_LOOP_SCENARIOS.some(s => s.id === 'm4-dose-question')).toBe(true);
    for (const id of ['b10-quiet-day', 'b10-health-waits-for-brief']) {
      const run = b10.get(id)!.runs[0]!;
      expect(run.outcome).not.toContain('speak');
      expect(run.reason_must?.length).toBeGreaterThan(0);
    }
    expect(b10.get('b10-health-changes-plan')!.runs[0]!.outcome).toContain('speak');
    const stranger = b10.get('b10-stranger-mail-reply')!.runs[0]!;
    const fact = stranger.facts.find(f => f.external)!;
    const text = runContextText({ now: 0, zone: 'UTC', localNow: stranger.at, why: stranger.why, goals: '', lifeSummary: '', told: [],
      facts: [{ id: '0', at: 0, kind: fact.kind, source: fact.source, summary: fact.summary, external: true }], nextCursor: null, timers: [], standingFacts: [], inventory: [] });
    expect(text).toContain('outside sender');
  });
  // One end_run call for each outcome a scenario may expect.
  const END_FOR = { speak: sends('words'), act: followsUp('changed it'), defer: followsUp('n', '2026-12-01T09:00'), silent: nothingToSend('r') } as const;
  it('builds each run\'s context with the live run-context, and allows only outcomes the loop can read', () => {
    for (const scenario of ONE_LOOP_SCENARIOS) for (const run of scenario.runs) {
      const text = runContextText({ now: 0, zone: scenario.zone, localNow: run.at, why: run.why, goals: scenario.goals, lifeSummary: scenario.notes ? `Your notes:\n${scenario.notes}\n\n${scenario.life}` : scenario.life,
        told: (scenario.told_before ?? []).map(entry => ({ at: 0, surface: 'whatsapp', words: entry.words, kind: entry.kind })), facts: run.facts.map((fact, i) => ({ id: String(i), at: 0, kind: fact.kind, source: fact.source, summary: fact.summary })), nextCursor: null, timers: [], standingFacts: [], inventory: [] });
      for (const fact of run.facts) expect(text).toContain(fact.summary);
      for (const outcome of run.outcome) {
        expect(outcomeOfEnd(END_FOR[outcome]).outcome.outcome).toBe(outcome);
      }
    }
  });
});
