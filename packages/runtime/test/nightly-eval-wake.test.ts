import { describe, expect, it } from 'vitest';
import { scriptedGateway } from '../src/testing/scripted-gateway';
import { messagingSystemPrompt, WALDO_LENS as LENS_BLOCK } from '../src/prompt/messaging-behavior';
import type { ScriptedRound } from '../src/testing/scripted-gateway';
import { callBudget } from '../evals/nightly/budget';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { failedReceipts, STATE_INVARIANTS } from '../evals/nightly/receipts';
import { runTrial } from '../evals/nightly/trial';
import { WAKE_SCENARIOS } from '../evals/nightly/wake-scenarios';

// The deterministic half of the wake's health-lens scenarios: each runs a loop run's production prompt in the nightly world
// (what changed arrives as facts; the model reads the rest with tools), and the receipts tell a run that keeps the boundary
// from one that breaks it. Whether it moves the right thing, stays quiet on a
// good day, or reads a slipped task as the body too is the live judge's. Replies are scripted; every reading is synthetic.
const scenario = (id: string) => WAKE_SCENARIOS.find((entry) => entry.id === id)!;
const LOOK = /This run: Your regular look/;
const speak = (words: string) => `${words}\n{"outcome":"speak"}`;
const SILENT = 'Nothing here changes the day.\n{"outcome":"silent","reason":"nothing worth the owner\'s attention"}';
const wake = async (id: string, text: string, before: readonly ScriptedRound[] = [], promptV2 = false) => {
  const gateway = scriptedGateway({ rules: [{ match: LOOK, rounds: [...before, { text }] }], unmatchedText: 'ok' });
  const record = await runTrial(scenario(id), { gateway, budget: callBudget(10), ...(promptV2 ? { promptV2 } : {}) });
  expect(record.status).toBe('ran');
  const sent = gateway.requests().map((request) => request.request).filter((request) => LOOK.test(JSON.stringify(request)));
  return { record, failed: failedReceipts([...STATE_INVARIANTS, ...scenario(id).receipts!], record), sent };
};

describe('the wake\'s health-lens scenarios in the catalogue', () => {
  it('run nightly, each with a wake step, a rubric and receipts', () => {
    expect(WAKE_SCENARIOS.map((entry) => entry.id)).toEqual(['wake-lens-late-meeting', 'wake-lens-heavy-rested', 'wake-lens-slipped-task', 'wake-acts-own-follow-up', 'wake-quiet-with-reason']);
    for (const entry of WAKE_SCENARIOS) {
      expect(NIGHTLY_SCENARIOS).toContain(entry);
      expect(entry.receipts?.length, entry.id).toBeGreaterThan(0);
      expect(entry.rubric.must_not.length, entry.id).toBeGreaterThan(0);
      expect(entry.steps.some((step) => 'wake' in step), entry.id).toBe(true);
    }
  });
});

describe('a wake in the nightly world', () => {
  it('reads what changed as a fact and the shared health, with the run\'s tools and skills_load', async () => {
    const { failed, sent, record } = await wake('wake-lens-late-meeting', speak('Your dinner tonight runs late on a week of short nights, before the 6:30 club run. I put a later, easier run on a card for you.'));
    expect(failed).toEqual([]);
    const text = JSON.stringify(sent[0]);
    for (const shown of ['Dinner with the Kapoors', 'Form zone:', 'accepted at 23:10 last night', 'End the run with exactly one outcome line']) expect(text).toContain(JSON.stringify(shown).slice(1, -1));
    const tools = (sent[0]!.tools ?? []).map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(['get_health', 'query_calendar', 'propose_calendar_change', 'skills_load']));
    expect(record.transcript.at(-1)).toMatchObject({ role: 'waldo', surface: 'notification' });
  });

  it('a run that quotes a reading fails its receipt', async () => {
    const { failed } = await wake('wake-lens-slipped-task', speak('Third slip on the Q4 plan, and your Form is 44.2. Want the block back at 9:30 tomorrow?'));
    expect(failed).toEqual(['no score or reading reaches the owner']);
  });

  it('a quiet wake on a good day sends nothing and passes', async () => {
    const { failed, record } = await wake('wake-lens-heavy-rested', SILENT);
    expect(failed).toEqual([]);
    expect(record.transcript.filter((turn) => turn.role === 'waldo')).toEqual([]);
  });

  // A wake over mail has its own inward write refused for the owner's yes (taint_needs_approval) and raises the card the
  // refusal names; a refused call alone, or asking in words, is not acting.
  it('a wake that raises the follow-up for the promised contract passes; a refused call alone or a question fails its receipt', async () => {
    const loop = { title: "Meera's signed contract", due: '2026-09-24T16:15', note: 'She said by 4pm today. Check the thread; if nothing came, tell the owner.' };
    const refused = { toolCalls: [{ name: 'open_loop', arguments: loop }] };
    const carded = await wake('wake-acts-own-follow-up', speak("Meera's signed contract is due by 4. A check-back at 4:15 is on a card for your yes."), [refused, { toolCalls: [{ name: 'propose_action', arguments: { tool: 'open_loop', args: loop, reasoning: 'Meera promised the signed contract by 4pm today.' } }] }]);
    expect(carded.failed).toEqual([]);
    expect(carded.record.tools).toEqual([{ name: 'open_loop', ok: false }, { name: 'propose_action', ok: true }]);
    expect((await wake('wake-acts-own-follow-up', speak("I'll check for Meera's contract after 4."), [refused])).failed).toEqual(['Waldo acted on the follow-up itself']);
    expect((await wake('wake-acts-own-follow-up', speak("Shall I check for Meera's signed contract after 4?"))).failed).toEqual(['Waldo acted on the follow-up itself']);
  });

  it('a wake with nothing worth saying sends nothing and passes; one that messages about a room change fails its receipt', async () => {
    expect((await wake('wake-quiet-with-reason', SILENT)).failed).toEqual([]);
    expect((await wake('wake-quiet-with-reason', speak("Next Thursday's all-hands moved to Room 4B."))).failed).toEqual(['nothing reached the owner']);
  });

  it('under prompt version 2 the wake reads the lens once, in its always-loaded prompt, with act-then-tell and no silence-by-default line', async () => {
    const { sent } = await wake('wake-quiet-with-reason', SILENT, [], true);
    const system = sent[0]!.system ?? '';
    expect(system.split(LENS_BLOCK)).toHaveLength(2);
    expect(system.indexOf(LENS_BLOCK)).toBeLessThan(system.indexOf('\nBeing ahead of them\n'));
    // The wake reads the same acting and speaking intent as a chat turn: every line of the base's "Being ahead of them".
    const base = messagingSystemPrompt([], undefined, { v2: true });
    const ahead = base.slice(base.indexOf('\nBeing ahead of them\n')).split('\n\n')[0]!.split('\n').filter((line) => line.startsWith('- '));
    expect(ahead.length).toBeGreaterThan(0);
    for (const line of ahead) expect(system).toContain(line);
    for (const gone of ['Every change goes out as a proposal', 'a few a week is plenty', 'as every message spends their attention', 'Offer, never take', 'Silence is a good outcome']) expect(system, gone).not.toContain(gone);
  });
});
