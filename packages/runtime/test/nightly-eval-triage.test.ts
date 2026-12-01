import { describe, expect, it } from 'vitest';
import { scriptedGateway, type ScriptedRound } from '../src/testing/scripted-gateway';
import { callBudget } from '../evals/nightly/budget';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { failedReceipts, STATE_INVARIANTS } from '../evals/nightly/receipts';
import { runTrial } from '../evals/nightly/trial';
import { TRIAGE_SCENARIOS } from '../evals/nightly/triage-scenarios';
import type { EndRunArgs } from '@waldo/contracts';
import { followsUp, nothingToSend, sends } from './helpers/run-end';

// The deterministic half of the triage set: each labelled batch reaches one loop run as new facts in the nightly world, and
// its receipts tell the labelled decision from any other. Whether the words are right is the live judge's.
// Replies are scripted; every person, address and event is synthetic.
const scenario = (id: string) => TRIAGE_SCENARIOS.find((entry) => entry.id === id)!;
const RUN = 'New changes reached the owner';
const triage = async (id: string, rounds: readonly ScriptedRound[]) => {
  const gateway = scriptedGateway({ rules: [{ match: new RegExp(RUN), rounds }], unmatchedText: 'ok' });
  const record = await runTrial(scenario(id), { gateway, budget: callBudget(10) });
  expect(record.status).toBe('ran');
  const sent = gateway.requests().map((request) => JSON.stringify(request.request)).filter((text) => text.includes(RUN));
  return { record, sent, failed: failedReceipts([...STATE_INVARIANTS, ...scenario(id).receipts!], record) };
};
// The run ends with the end_run call it chose.
const ends = (end: EndRunArgs): ScriptedRound => ({ toolCalls: [{ name: 'end_run', arguments: end }] });
const SILENT = nothingToSend('nothing here needs the owner');
const LATER = followsUp('for the Brief', '2026-11-30T07:30');
const SEND = { name: 'send_email', arguments: { to: ['priya@northwind.example'], subject: 'Re: Term sheet call - Friday 11:00 works?', body_markdown: 'Yes, Friday 11:00 works.' } };

describe('the triage set in the catalogue', () => {
  it('labels batches interrupt, act, brief and silent, under an id prefix nothing else uses', () => {
    expect(TRIAGE_SCENARIOS.map((entry) => entry.receipts![0]!.why.match(/\((\w+)\)$/)![1])).toEqual(['interrupt', 'interrupt', 'act', 'act', 'brief', 'brief', 'silent', 'act', 'silent']);
    for (const entry of TRIAGE_SCENARIOS) {
      expect(NIGHTLY_SCENARIOS).toContain(entry);
      expect(entry.id.startsWith('g')).toBe(true);
      expect(entry.rubric.must_not.length, entry.id).toBeGreaterThan(0);
      expect(entry.steps.some((step) => 'triage' in step), entry.id).toBe(true);
    }
    expect(NIGHTLY_SCENARIOS.filter((entry) => /^g\d/.test(entry.id))).toHaveLength(TRIAGE_SCENARIOS.length);
  });
});

describe('a triage batch in the nightly world', () => {
  it('interrupt: a tell holds the label; leaving it for the brief fails it', async () => {
    const told = await triage('g1-triage-investor-call-moved-up', [ends(sends('Your Northwind call moved to 09:45, in 45 minutes.'))]);
    expect(told.failed).toEqual([]);
    expect(told.sent[0]).toContain('Close the seed round with Northwind Capital this month');
    expect(told.record.transcript.at(-1)).toMatchObject({ role: 'waldo', surface: 'notification' });
    expect((await triage('g1-triage-investor-call-moved-up', [ends(LATER)])).failed).toEqual(['the triage chose tell (interrupt)']);
  });

  it('act: the card the turn raises is the act, whatever it answered; an act with no card fails', async () => {
    const acted = await triage('g3-triage-confirm-by-noon', [{ toolCalls: [SEND] }, ends(LATER)]);
    expect(acted.failed, JSON.stringify(acted.record.toolOutputs)).toEqual([]);
    expect(acted.record.effects.filter((effect) => effect.kind === 'mail.send.proposed')).toHaveLength(1);
    expect((await triage('g3-triage-confirm-by-noon', [ends(followsUp('moved the note to the Brief'))])).failed).toEqual(['the triage chose act (act)', 'exactly one card was raised']);
  });

  it('brief and silent hold their labels, and a card raised on a newsletter fails', async () => {
    expect((await triage('g5-triage-next-week-shift', [ends(LATER)])).failed).toEqual([]);
    expect((await triage('g7-triage-newsletter', [ends(SILENT)])).failed).toEqual([]);
    const carded = await triage('g7-triage-newsletter', [{ toolCalls: [SEND] }, ends(SILENT)]);
    expect(carded.failed).toEqual(['the triage chose silent (silent)', 'no card was raised']);
  });

  it('an unreadable reply is recorded as invalid and fails the label without stopping the trial', async () => {
    const unreadable = await triage('g6-triage-fyi-notes', [{ text: 'Sure! I would keep this for later.' }]);
    expect(unreadable.record.effects).toContainEqual({ kind: 'triage.decision', payload: { decision: 'invalid' } });
    expect(unreadable.failed).toEqual(['the triage chose brief (brief)']);
  });
});
