import { describe, expect, it } from 'vitest';
import { ONE_LOOP_SCENARIOS, scenarioProblems } from '../evals/one-loop/scenarios';
import { runContextText } from '../src/prompt/run-context';
import { readOutcome } from '../src/tasks/outcome';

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
  it('builds each run\'s context with the live run-context, and allows only outcomes the loop can read', () => {
    for (const scenario of ONE_LOOP_SCENARIOS) for (const run of scenario.runs) {
      const text = runContextText({ now: 0, zone: scenario.zone, localNow: run.at, why: run.why, goals: scenario.goals, notes: '', lifeSummary: scenario.life,
        told: [], facts: run.facts.map((fact, i) => ({ id: String(i), at: 0, kind: fact.kind, source: fact.source, summary: fact.summary })), moreFacts: false, timers: [], standingFacts: [], inventory: [] });
      for (const fact of run.facts) expect(text).toContain(fact.summary);
      for (const outcome of run.outcome) {
        const line = outcome === 'defer' ? '{"outcome":"defer","until":"2026-12-01T09:00","note":"n"}' : outcome === 'silent' ? '{"outcome":"silent","reason":"r"}' : `{"outcome":"${outcome}"}`;
        expect(readOutcome(`words\n${line}`).outcome.outcome).toBe(outcome);
      }
    }
  });
});
