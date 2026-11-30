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
    const text = runContextText({ now: 0, zone: 'UTC', localNow: stranger.at, why: stranger.why, goals: '', notes: '', lifeSummary: '', told: [],
      facts: [{ id: '0', at: 0, kind: fact.kind, source: fact.source, summary: fact.summary, external: true }], nextCursor: null, timers: [], standingFacts: [], inventory: [] });
    expect(text).toContain('outside sender');
  });
  it('builds each run\'s context with the live run-context, and allows only outcomes the loop can read', () => {
    for (const scenario of ONE_LOOP_SCENARIOS) for (const run of scenario.runs) {
      const text = runContextText({ now: 0, zone: scenario.zone, localNow: run.at, why: run.why, goals: scenario.goals, notes: '', lifeSummary: scenario.life,
        told: [], facts: run.facts.map((fact, i) => ({ id: String(i), at: 0, kind: fact.kind, source: fact.source, summary: fact.summary })), nextCursor: null, timers: [], standingFacts: [], inventory: [] });
      for (const fact of run.facts) expect(text).toContain(fact.summary);
      for (const outcome of run.outcome) {
        const line = outcome === 'defer' ? '{"outcome":"defer","until":"2026-12-01T09:00","note":"n"}' : outcome === 'silent' ? '{"outcome":"silent","reason":"r"}' : `{"outcome":"${outcome}"}`;
        expect(readOutcome(`words\n${line}`).outcome.outcome).toBe(outcome);
      }
    }
  });
});
