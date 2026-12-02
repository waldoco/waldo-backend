// The behaviour prompt's worked examples stay unlike every task an eval scores, so a run measures judgment rather than
// recall of an example: no owner message in a nightly scenario or a one-loop pack case may be about what an example is about.
import { describe, expect, it } from 'vitest';
import { messagingSystemPrompt } from '../src/prompt/messaging-behavior';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { ONE_LOOP_SCENARIOS } from '../evals/one-loop/scenarios';

// The words that name each example's situation. A scenario that uses one is too close to that example.
const SUBJECTS: Readonly<Record<string, readonly string[]>> = {
  'A school mail moves Friday pickup': ['pickup', 'school'],
  "They've slept short all week, they give a keynote": ['keynote'],
  'Their insurer wants an answer': ['insurer', 'premium'],
  'Organise a farewell for Dev': ['farewell'],
};

// What the owner says in a scored task: a nightly step's words, a pack case's owner message.
const ownerWords = (value: unknown, out: string[] = []): string[] => {
  if (Array.isArray(value)) for (const item of value) ownerWords(item, out);
  else if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    if (typeof row.say === 'string') out.push(row.say);
    if (row.kind === 'owner_message' && typeof row.summary === 'string') out.push(row.summary);
    for (const item of Object.values(row)) ownerWords(item, out);
  }
  return out;
};

describe('the worked examples', () => {
  const prompt = messagingSystemPrompt([]);
  const examples = prompt.slice(prompt.indexOf('Examples (copy the judgment')).split('\n\n')[0]!.split('\n').filter((line) => line.startsWith('- '));

  it('names the situation of every example', () => {
    expect(examples).toHaveLength(Object.keys(SUBJECTS).length);
    for (const anchor of Object.keys(SUBJECTS)) expect(examples.filter((line) => line.includes(anchor)), anchor).toHaveLength(1);
  });

  it.each(Object.entries(SUBJECTS))('"%s" is unlike every scored task', (_anchor, words) => {
    const tasks = [...NIGHTLY_SCENARIOS, ...ONE_LOOP_SCENARIOS].map((scenario) => [scenario.id, ownerWords(scenario).join('\n').toLowerCase()] as const);
    expect(tasks.filter(([, text]) => text.length > 0).length).toBeGreaterThan(100);
    for (const word of words) expect(tasks.filter(([, text]) => new RegExp(`\\b${word}\\b`).test(text)).map(([id]) => id), word).toEqual([]);
  });
});
