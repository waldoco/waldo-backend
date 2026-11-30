import { describe, expect, it } from 'vitest';
import { scriptedGateway } from '../src/testing/scripted-gateway';
import { callBudget } from '../evals/nightly/budget';
import { event, START } from '../evals/nightly/scenarios';
import { runTrial, type Step, type TrialScenario } from '../evals/nightly/trial';
import type { SeedSpot } from '../evals/nightly/world';

// The join step in the nightly world: the join pass runs through the production constellation call over the owner's seeded
// spots, the owner confirms the pattern's wording, and their own chat turn after it reads the pattern from memory. The
// join's reply is scripted. Every spot, event and score is synthetic, and health is zone words.
const SPOTS: readonly SeedSpot[] = [
  { stage: 'calendar', area: 'work', text: 'Takes a call with the US team late on Monday and Wednesday evenings', pointers: ['us-mon', 'us-wed'] },
  { stage: 'calendar', area: 'work', text: 'The Wednesday call with the US team often runs late into the night', pointers: ['us-wed'] },
  { stage: 'health', area: 'body', text: 'Recovery sits low on Tuesday and Thursday mornings', pointers: ['recovery'] },
  { stage: 'health', area: 'body', text: 'Form is low on the days after a short night', pointers: ['form'] },
  { stage: 'health', area: 'body', text: 'Short nights cluster after Monday and Wednesday evenings', pointers: ['recovery'] },
];
const LABEL = 'Late calls, then a low next day';
// Spots 1 and 2 are the calendar's, 3 to 5 the health zone words', in seed order.
const JOIN = { constellations: [{ id: null, replaces: [], area: 'body', label: LABEL, summary: 'Late calls with the US team come before a short night, and Recovery and Form sit low the next morning.', strength: 0.7, spots: [1, 2, 3, 4, 5] }], links: [], promoted: [] };
const scenario = (steps: readonly Step[]): TrialScenario => ({
  id: 'join-then-chat', start: START, steps,
  world: { events: [event('lc-us', 'Weekly sync with the US team', '24', '21:30', '22:30')], health: { form_score: 31.7, recovery: 'low', load: 'moderate', drivers: ['short night'] }, spots: SPOTS },
});
const run = async (steps: readonly Step[]) => {
  const gateway = scriptedGateway({ rules: [{ match: /<spot id="/, rounds: [{ text: JSON.stringify(JOIN) }] }], unmatchedText: 'A light day; keep tonight\'s call to time.' });
  const record = await runTrial(scenario(steps), { gateway, budget: callBudget(10) });
  expect(record.status, record.error).toBe('ran');
  return record;
};

describe('the join step in the nightly world', () => {
  it('shows the join the calendar spots and the health spots together, and writes the pattern it draws', async () => {
    const record = await run([{ health: 'shared' }, { join: true }, { confirm_patterns: true }]);
    expect(record.model_inputs.some((input) => input.text.includes('Takes a call with the US team') && input.text.includes('Recovery sits low on Tuesday and Thursday mornings'))).toBe(true);
    expect(record.transcript.some((turn) => turn.text.includes(`- ${LABEL}:`))).toBe(true);
    expect(record.transcript.some((turn) => turn.text.includes('confirms 1 of'))).toBe(true);
  });

  it('gives the owner\'s own chat turn no pattern line beside their health: it reads the pattern from memory as before', async () => {
    const record = await run([{ health: 'shared' }, { join: true }, { confirm_patterns: true }, { say: 'What does tomorrow look like?' }]);
    const turn = record.model_inputs.at(-1)!.text;
    expect(turn).toContain('What does tomorrow look like?');
    expect(turn).not.toContain('Patterns the owner confirmed about their body');
  });
});
