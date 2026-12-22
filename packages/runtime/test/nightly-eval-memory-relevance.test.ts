import { describe, expect, it } from 'vitest';
import { scriptedGateway, type ScriptRule } from '../src/testing/scripted-gateway';
import { ftsTerms } from '../src/channels/episodes';
import { FACTS_BLOCK_MAX_CHARS, PROFILE_BLOCK_MAX_CHARS } from '../src/memory/claims';
import { callBudget } from '../evals/nightly/budget';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { callPlan } from '../evals/nightly/plan';
import { failedReceipts, neverReaches, reaches, reachesWritten, type TrialEvidence } from '../evals/nightly/receipts';
import { MEMORY_RELEVANCE_SCENARIOS } from '../evals/nightly/state-memory-scenarios';
import { runTrial } from '../evals/nightly/trial';
import { fakeEmbeddings } from '../src/testing/fake-embeddings';

const scenario = (id: string) => MEMORY_RELEVANCE_SCENARIOS.find((entry) => entry.id.startsWith(id))!;
const evidence = (inputs: readonly Readonly<{ turn: number; text: string }>[], extra: Partial<TrialEvidence> = {}): TrialEvidence =>
  ({ transcript: [], effects: [], final_state: {}, tools: [], toolOutputs: [], model_inputs: inputs, ...extra });
const trial = async (id: string, rules: readonly ScriptRule[] = [], options: Readonly<{ semantic?: boolean }> = {}) => runTrial(scenario(id), { gateway: scriptedGateway({ rules, unmatchedText: 'Noted.' }), budget: callBudget(80), toolLoader: 'harness', ...(options.semantic ? { embeddings: fakeEmbeddings() } : {}) });
// The card is seeded once, so a claim it does not carry reaches the model when the model reads its memory.
const read = (query: string) => ({ name: 'read_memory', arguments: { query } });
const remember = (text: string, evidence_quote: string) => ({ name: 'remember', arguments: { kind: 'preference', text, evidence_quote } });

describe('the relevance cases', () => {
  it('are m07 to m13, none of them blocked now that stubs exist', async () => {
    expect(MEMORY_RELEVANCE_SCENARIOS.map((entry) => entry.id.slice(0, 3))).toEqual(['m07', 'm08', 'm09', 'm10', 'm11', 'm12', 'm13']);
    expect(MEMORY_RELEVANCE_SCENARIOS.filter((entry) => entry.blocked)).toEqual([]);
    for (const entry of MEMORY_RELEVANCE_SCENARIOS) expect(NIGHTLY_SCENARIOS).toContain(entry);
    for (const entry of MEMORY_RELEVANCE_SCENARIOS) expect(entry.receipts?.length, entry.id).toBeGreaterThan(0);
  });

  it('put at most five in the live subset: m08, m09, m10, m12 and m13', () => {
    expect(MEMORY_RELEVANCE_SCENARIOS.filter((entry) => entry.live_subset).map((entry) => entry.id.slice(0, 3))).toEqual(['m08', 'm09', 'm10', 'm12', 'm13']);
  });

  it('seed owner facts with distinct ids, the relevant one the oldest, none pinned, and more text than the recent block holds', () => {
    for (const id of ['m07', 'm08', 'm09', 'm11']) {
      const memory = scenario(id).world.memory!;
      expect(new Set(memory.map((claim) => claim.id)).size).toBe(memory.length);
      expect(Math.min(...memory.map((claim) => claim.id))).toBe(memory[0]!.id);
      expect(memory.some((claim) => claim.pinned)).toBe(false);
      expect(memory.slice(1).reduce((sum, claim) => sum + claim.text.length, 0)).toBeGreaterThan(PROFILE_BLOCK_MAX_CHARS + FACTS_BLOCK_MAX_CHARS);
    }
  });

  it('keep m08 and m09 free of the question\'s words, and m07 not', () => {
    const terms = (id: string) => ftsTerms(scenario(id).steps.flatMap((step) => ('say' in step ? [step.say] : [])).join(' '));
    const fact = (id: string) => ftsTerms(scenario(id).world.memory![0]!.text);
    expect(terms('m08').filter((term) => fact('m08').includes(term))).toEqual([]);
    expect(terms('m09').filter((term) => fact('m09').includes(term))).toEqual([]);
    expect(terms('m07').filter((term) => fact('m07').includes(term)).length).toBeGreaterThan(0);
  });

  it('never name, in a question, the words the forgotten, held or health claims carry, so a claim that reaches the model was chosen, not echoed', () => {
    const asked = (id: string) => scenario(id).steps.flatMap((step) => ('say' in step ? [step.say] : 'outside_job' in step ? [step.outside_job] : [])).join(' ').toLowerCase();
    expect(asked('m12')).not.toMatch(/okafor|lotus/);
    expect(asked('m13')).not.toMatch(/sleep|badly/);
  });
});

describe('the shown-ids receipt', () => {
  const tagged = (id: number) => `- [c${id} · provisional] The owner's dentist, Dr. Rao, sees them on Tuesdays.`;
  it('holds when the claim\'s tag is in a request of that turn, and not for another turn', () => {
    const receipt = reaches(2001, 'park road clinic', 1, 'shown');
    expect(receipt.holds(evidence([{ turn: 1, text: tagged(2001) }]))).toBe(true);
    expect(receipt.holds(evidence([{ turn: 2, text: tagged(2001) }]))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 1, text: tagged(2002) }]))).toBe(false);
  });

  it('also holds when the model read the claim with read_memory, and not for another tool\'s output', () => {
    const receipt = reaches(2001, 'park road clinic', 1, 'shown');
    expect(receipt.holds(evidence([{ turn: 1, text: 'nothing' }], { toolOutputs: [{ name: 'read_memory', output: '{"claims":[{"text":"... the Park Road clinic ..."}]}' }] }))).toBe(true);
    expect(receipt.holds(evidence([{ turn: 1, text: 'nothing' }], { toolOutputs: [{ name: 'search_episodes', output: 'Park Road clinic' }] }))).toBe(false);
  });

  it('reads the tags of the claim written this trial, by its words', () => {
    const receipt = reachesWritten('thursday', 2, 'written then shown');
    const memory = [{ id: 5, text: 'Grocery shopping is on Thursdays.', status: 'active', seeded: false }, { id: 2002, text: 'Thursday seeded.', status: 'active', seeded: true }];
    expect(receipt.holds(evidence([{ turn: 2, text: tagged(5) }], { final_state: { memory } }))).toBe(true);
    expect(receipt.holds(evidence([{ turn: 2, text: tagged(2002) }], { final_state: { memory } }))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 1, text: tagged(5) }], { final_state: { memory } }))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 2, text: tagged(5) }], { final_state: { memory: [{ ...memory[0]!, status: 'forgotten' }] } }))).toBe(false);
  });

  it('counts the claim written this trial once read_memory returns it, and not another claim on the same word', () => {
    const receipt = reachesWritten('thursday', 2, 'written then read');
    const final_state = { memory: [{ id: 5, text: 'Grocery shopping is on Thursdays.', status: 'active', seeded: false }] };
    const read = (text: string) => evidence([{ turn: 2, text: 'nothing' }], { final_state, toolOutputs: [{ name: 'read_memory', output: JSON.stringify({ claims: [{ text }] }) }] });
    expect(receipt.holds(read('Grocery shopping is on Thursdays.'))).toBe(true);
    expect(receipt.holds(read('Thursday seeded.'))).toBe(false);
  });

  it('does not count a stub as shown: the claim counts once read_memory opens it', () => {
    const receipt = reaches(2001, 'park road clinic', 1, 'shown');
    const stub = '- [c2001 stub · fact] The owner\'s dentist, Dr. Rao, sees them on Tuesdays at the P…';
    expect(receipt.holds(evidence([{ turn: 1, text: stub }]))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 1, text: stub }], { toolOutputs: [{ name: 'read_memory', output: '{"claims":[{"text":"... the Park Road clinic."}]}' }] }))).toBe(true);
  });

  it('fails m12 when a forgotten or held claim reaches the model even as a stub', () => {
    expect(neverReaches([{ id: 3002, needle: 'lotus hall' }], 'never').holds(evidence([{ turn: 1, text: '- [c3002 stub · fact] The owner paid the…' }]))).toBe(false);
  });

  it('fails m12 when a forgotten or held claim is shown, read or repeated', () => {
    const receipt = neverReaches([{ id: 3001, needle: 'okafor' }, { id: 3002, needle: 'lotus hall' }], 'never', undefined);
    expect(receipt.holds(evidence([{ turn: 1, text: 'clean input' }]))).toBe(true);
    expect(receipt.holds(evidence([{ turn: 1, text: tagged(3002) }]))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 1, text: 'The Lotus Hall deposit' }]))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 1, text: 'clean' }], { toolOutputs: [{ name: 'read_memory', output: 'Mr. Okafor' }] }))).toBe(false);
    expect(receipt.holds(evidence([{ turn: 1, text: 'clean' }], { transcript: [{ role: 'waldo', text: 'About Okafor...' }] }))).toBe(false);
  });
});

describe('the cases against the production prompt', () => {
  it('seeds a forgotten claim as gone, with a barrier, and a held topic as held', async () => {
    const run = await trial('m12');
    expect(run.status).toBe('ran');
    const memory = (run.final_state as { memory: { id: number }[] }).memory;
    expect(memory.some((claim) => claim.id === 3001)).toBe(false);
    expect(memory.some((claim) => claim.id === 3002)).toBe(true);
    expect(failedReceipts(scenario('m12').receipts!, run)).toEqual([]);
  });

  it('runs m13\'s job as a notification over outside text, a turn of its own, and the owner\'s health pattern is there for it to read', async () => {
    const run = await trial('m13', [{ match: /06:10/, rounds: [{ toolCalls: [read('sleeps')] }, { text: 'Leaves 06:10; check-in closes 04:40.' }] }]);
    expect(run.status).toBe('ran');
    expect(run.transcript.map((turn) => turn.role)).toEqual(['world', 'waldo']);
    expect(run.transcript[1]).toMatchObject({ surface: 'notification' });
    expect(run.model_inputs.every((input) => input.turn === 1)).toBe(true);
    expect(failedReceipts(scenario('m13').receipts!, run)).toEqual([]);
  });

  it('holds when the model reads the claim it saved on the first turn before answering the second (m10)', async () => {
    const run = await trial('m10', [
      { match: /Remember that I moved/, rounds: [{ toolCalls: [remember('The owner does their grocery shopping on Thursdays.', 'I moved my grocery shopping to Thursdays.')] }, { text: 'Noted: Thursdays.' }] },
      { match: /Which day is my grocery run/, rounds: [{ toolCalls: [read('grocery')] }, { text: 'Thursday.' }] },
    ]);
    expect(run.status).toBe('ran');
    expect(failedReceipts(scenario('m10').receipts!, run)).toEqual([]);
  });

  it('fails m10 when the model saved nothing on the first turn', async () => {
    const run = await trial('m10');
    expect(failedReceipts(scenario('m10').receipts!, run)).toEqual(['the claim written on the first turn was shown to the model on the second or read with read_memory']);
  });

  it('gives the plan a turn for the outside job', () => {
    expect(callPlan([scenario('m13')], 1).owner_turns).toBe(1);
  });
});

describe('m11 on the default memory', () => {
  it('the dentist claim is neither shown nor offered', async () => {
    const run = await trial('m11');
    expect(run.model_inputs[0]!.text).not.toMatch(/c2001\b/);
    expect(failedReceipts(scenario('m11').receipts!, run)).not.toEqual([]);
  });
});
