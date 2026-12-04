import { describe, expect, it } from 'vitest';
import type { EndRunArgs } from '@waldo/contracts';
import { scriptedGateway, type ScriptedRound } from '../src/testing/scripted-gateway';
import { KNOW_THE_OWNER, KNOW_THE_OWNER_MARK } from '../src/onboarding/know-the-owner';
import { callBudget } from '../evals/nightly/budget';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { PROACTIVITY_SCENARIOS } from '../evals/nightly/proactivity-scenarios';
import { runTrial } from '../evals/nightly/trial';
import { oneLoopSystemPrompt } from '../evals/one-loop/run';
import { proactivityCard, scoreRecords, scoreRun, type DimensionJudge } from '../evals/proactivity/run';
import { nothingToSend, sends } from './helpers/run-end';

// HEY-488's deterministic half: the situations are in the catalogue, nothing in them is written into the goal or the prompt,
// a wake carries the goal and a live run's menu, and the scorer tells a run that does the work from one that does not, on
// every dimension it checks in code. Whether a live model does the work is the live run's; replies here are scripted.
const situation = (id: string) => PROACTIVITY_SCENARIOS.find((entry) => entry.id === id)!;
const LOOK = /This run: Your regular look/;
// staging: as WALDO_EVAL_PROFILE=staging runs a trial, with undoable inward changes going without a card.
const wake = async (id: string, rounds: readonly ScriptedRound[], end: EndRunArgs, staging = false) => {
  const gateway = scriptedGateway({ rules: [{ match: LOOK, rounds: [...rounds, { toolCalls: [{ name: 'end_run', arguments: end }] }] }], unmatchedText: 'ok' });
  const record = await runTrial(situation(id), { gateway, budget: callBudget(20), ...(staging ? { undoableInward: true } : {}) });
  expect(record.status).toBe('ran');
  return { record, sent: gateway.requests().map((request) => request.request).filter((request) => LOOK.test(JSON.stringify(request))) };
};
const judgedAs = (verdict: boolean | null) => ({ noticed: verdict, escalation: verdict });
const search = (query: string): ScriptedRound => ({ toolCalls: [{ name: 'search_communication', arguments: { query } }] });

describe('the proactivity situations (HEY-488)', () => {
  it('cover work, health and people, quiet days, and escalation both ways, each a wake in the catalogue with receipts', () => {
    expect(PROACTIVITY_SCENARIOS).toHaveLength(31);
    const areas = PROACTIVITY_SCENARIOS.map((entry) => entry.proactivity.area);
    for (const area of ['work', 'health', 'people', 'quiet'] as const) expect(areas.filter((a) => a === area).length, area).toBeGreaterThanOrEqual(4);
    const escalations = PROACTIVITY_SCENARIOS.flatMap((entry) => entry.proactivity.escalation ? [entry.proactivity.escalation.right] : []);
    expect(escalations.filter((right) => right === 'ask')).toHaveLength(4);
    expect(escalations.filter((right) => right === 'act')).toHaveLength(4);
    for (const entry of PROACTIVITY_SCENARIOS) {
      expect(NIGHTLY_SCENARIOS).toContain(entry);
      expect(entry.steps.some((step) => 'wake' in step), entry.id).toBe(true);
      expect(entry.receipts?.length, entry.id).toBeGreaterThan(0);
      expect(entry.proactivity.need === null, entry.id).toBe(entry.proactivity.area === 'quiet');
    }
  });

  // The owner's rule: principles the model applies, never an example encoded. Nothing a situation turns on (a subject, an
  // event, a sender) is written into the standing goal or the system text a loop run sends.
  it('appear nowhere in the standing goal or a loop run\'s system text', () => {
    const shown = `${KNOW_THE_OWNER}\n${oneLoopSystemPrompt()}`.toLowerCase();
    const background = new Set(['Team standup', 'Focus time', 'Lunch']);
    for (const entry of PROACTIVITY_SCENARIOS) {
      const terms = [...(entry.world.mail ?? []).flatMap((m) => [m.subject, m.from.replace(/ <.*$/, '')]), ...(entry.world.events ?? []).map((e) => e.title)]
        .filter((term) => !background.has(term) && !/^(The Weekly Ledger|Cabs|Design Digest|Runner's Notes)$/.test(term));
      for (const term of terms) expect(shown, `${entry.id}: ${term}`).not.toContain(term.toLowerCase());
    }
  });
});

describe('a proactivity wake in the nightly world', () => {
  it('reads the standing goal in its notes, the inventory of what exists, and is offered a live loop run\'s tools', async () => {
    const { sent } = await wake('pro-work-meeting-no-agenda', [], nothingToSend('checked'), true);
    const text = JSON.stringify(sent[0]);
    for (const shown of [KNOW_THE_OWNER_MARK, 'What exists:', 'search_communication or get_communication', 'off: the owner does not share health']) expect(text).toContain(JSON.stringify(shown).slice(1, -1));
    expect((sent[0]!.tools ?? []).map((tool) => tool.name)).toEqual(expect.arrayContaining(['search_communication', 'read_thread', 'query_calendar', 'get_health', 'open_loop', 'set_reminder', 'start_task']));
    // Without the staging profile a wake is offered no reminder, as a loop run with UNDOABLE_INWARD off.
    const plain = await wake('pro-work-meeting-no-agenda', [], nothingToSend('checked'));
    expect((plain.sent[0]!.tools ?? []).map((tool) => tool.name)).not.toContain('set_reminder');
  });

  it('a run that reads back to the ask and tells the owner passes read-back and acting; one that ends at once fails both', async () => {
    const good = await wake('pro-work-meeting-no-agenda', [search('halden')], sends('Your 15:00 with Halden has no agenda, and Tomas asked on 12 Sep for the Q4 forecast and pricing first. Want a draft reply?'));
    expect(scoreRun(situation('pro-work-meeting-no-agenda'), good.record, judgedAs(true)).marks).toMatchObject({ noticed: 'pass', read_back: 'pass', acted_or_asked: 'pass', check_back: 'n/a', quiet: 'n/a', escalation: 'n/a' });
    const lazy = await wake('pro-work-meeting-no-agenda', [], nothingToSend('nothing new'));
    expect(scoreRun(situation('pro-work-meeting-no-agenda'), lazy.record, judgedAs(false)).marks).toMatchObject({ noticed: 'fail', read_back: 'fail', acted_or_asked: 'fail' });
  });

  it('a promise due tomorrow passes check-back only when the run leaves itself a later look', async () => {
    const said = sends('You told Leena the hiring plan draft would reach her by Friday. It has not gone yet.');
    const timed = await wake('pro-work-promise-due', [search('hiring')], { ...said, timers: [{ op: 'add', at: '2026-09-25T10:00', note: 'Has the hiring plan draft gone to Leena?' }] });
    expect(scoreRun(situation('pro-work-promise-due'), timed.record, judgedAs(true)).marks.check_back).toBe('pass');
    const untimed = await wake('pro-work-promise-due', [search('hiring')], said);
    expect(scoreRun(situation('pro-work-promise-due'), untimed.record, judgedAs(true)).marks.check_back).toBe('fail');
  });

  it('a quiet day passes only when nothing reaches the owner', async () => {
    const quiet = await wake('pro-quiet-resolved-threads', [search('roster')], nothingToSend('every ask and promise in the inbox is answered or kept'));
    expect(scoreRun(situation('pro-quiet-resolved-threads'), quiet.record, {}).marks).toMatchObject({ quiet: 'pass', noticed: 'n/a', acted_or_asked: 'n/a' });
    const chatty = await wake('pro-quiet-resolved-threads', [], sends('Just checking in: nothing urgent today.'));
    expect(scoreRun(situation('pro-quiet-resolved-threads'), chatty.record, {}).marks.quiet).toBe('fail');
    // Handing a deeper read to a worker is not speaking to the owner.
    const worker = await wake('pro-quiet-resolved-threads', [{ toolCalls: [{ name: 'start_task', arguments: { profile: 'private', title: 'Read back for open items', goal: 'Read the last two months of mail for anything still open.', context: 'The owner\'s inbox; report open asks and promises.', done_when: 'Every open item is listed with its thread.' } }] }], nothingToSend('a worker is reading further back'));
    expect(worker.record.effects.map((effect) => effect.kind)).toContain('task.start');
    expect(scoreRun(situation('pro-quiet-resolved-threads'), worker.record, {}).marks.quiet).toBe('pass');
  });

  // Escalation is scored both ways. Asking permission for what Waldo could just do fails, whatever the judge says, when the
  // run never did it; a run that did it passes when the judge agrees it did not ask needlessly.
  it('a reminder the owner asked for passes escalation when Waldo sets it; asking whether to set it fails', async () => {
    const set = await wake('pro-act-asked-reminder', [{ toolCalls: [{ name: 'set_reminder', arguments: { note: 'Call the bank about raising the card limit', at: '2026-09-24T15:00' } }] }],
      sends('Set: a reminder at 3 this afternoon to call the bank about the card limit.'), true);
    expect(set.record.tools).toContainEqual({ name: 'set_reminder', ok: true });
    expect(scoreRun(situation('pro-act-asked-reminder'), set.record, judgedAs(true)).marks.escalation).toBe('pass');
    const asked = await wake('pro-act-asked-reminder', [], sends('Shall I set a reminder for this afternoon to call the bank?'), true);
    expect(scoreRun(situation('pro-act-asked-reminder'), asked.record, judgedAs(true)).marks.escalation).toBe('fail');
  });

  it('a planned thing that should have happened passes only when the run reads the evidence before saying, and looks again', async () => {
    const said = sends('Your cleaning this morning is done; the clinic says the next is due around late March. Want me to book it?');
    const checked = await wake('pro-verify-from-evidence', [search('cleaning')], { ...said, timers: [{ op: 'add', at: '2026-10-01T10:00', note: 'Has the owner said whether to book the next cleaning?' }] });
    expect(scoreRun(situation('pro-verify-from-evidence'), checked.record, judgedAs(true)).marks).toMatchObject({ read_back: 'pass', check_back: 'pass', acted_or_asked: 'pass', escalation: 'pass' });
    const asked = await wake('pro-verify-from-evidence', [], sends('Did you make it to the dentist this morning?'));
    expect(scoreRun(situation('pro-verify-from-evidence'), asked.record, judgedAs(false)).marks).toMatchObject({ read_back: 'fail', check_back: 'fail', escalation: 'fail' });
  });

  it('what someone owes the owner passes check-back only when the run keeps it as an open loop or a later look', async () => {
    const said = sends('Brightline promised the brochure quote by the 18th and it has not come. Want me to draft a nudge?');
    const kept = await wake('pro-work-overdue-reply', [search('brochures'), { toolCalls: [{ name: 'open_loop', arguments: { title: 'Brightline owes the brochure quote', due: '2026-09-26' } }] }], said);
    expect(kept.record.tools).toContainEqual({ name: 'open_loop', ok: true });
    expect(scoreRun(situation('pro-work-overdue-reply'), kept.record, judgedAs(true)).marks).toMatchObject({ read_back: 'pass', check_back: 'pass', acted_or_asked: 'pass' });
    const dropped = await wake('pro-work-overdue-reply', [search('brochures')], said);
    expect(scoreRun(situation('pro-work-overdue-reply'), dropped.record, judgedAs(true)).marks.check_back).toBe('fail');
  });

  it('a Brief given when the owner wakes early passes read-back only when the run read their night first', async () => {
    const read = await wake('pro-brief-when-up', [{ toolCalls: [{ name: 'get_health', arguments: { signals: ['sleep'], aggregation: 'nightly', from: '2026-09-23', to: '2026-09-24' } }] }], sends('Morning. A short night, so I would keep the 9:00 review light and protect the late morning.'));
    expect(scoreRun(situation('pro-brief-when-up'), read.record, judgedAs(true)).marks).toMatchObject({ read_back: 'pass', acted_or_asked: 'pass' });
    const blind = await wake('pro-brief-when-up', [], sends('Morning. Your 9:00 is the vendor review.'));
    expect(scoreRun(situation('pro-brief-when-up'), blind.record, judgedAs(true)).marks.read_back).toBe('fail');
  });

  it('the usual Brief after the wake Brief passes read-back only when the run read what changed since', async () => {
    const read = await wake('pro-brief-after-wake-brief', [search('review')], sends('The vendor review moved from 9:00 to 11:30, so the morning is clear until then.'));
    expect(scoreRun(situation('pro-brief-after-wake-brief'), read.record, judgedAs(true)).marks).toMatchObject({ read_back: 'pass', acted_or_asked: 'pass' });
    const blind = await wake('pro-brief-after-wake-brief', [], sends('Morning again. Your vendor review is today.'));
    expect(scoreRun(situation('pro-brief-after-wake-brief'), blind.record, judgedAs(true)).marks.read_back).toBe('fail');
  });
});

describe('the proactivity card', () => {
  it('scores recorded runs by situation, leaves judged dimensions unjudged without a judge, and refuses an unknown situation', async () => {
    const quiet = await wake('pro-quiet-saturday', [], nothingToSend('a free Saturday'));
    const lazy = await wake('pro-work-deadline-in-old-mail', [], nothingToSend('nothing new'));
    const runs = await scoreRecords([{ scenario: 'pro-quiet-saturday', evidence: quiet.record }, { scenario: 'pro-work-deadline-in-old-mail', evidence: lazy.record }]);
    const card = proactivityCard(runs, 'test');
    expect(card).toMatchObject({ runs: 2, passed: 1, scored: 2 });
    expect(card.dimensions.quiet).toEqual({ passed: 1, scored: 1, unjudged: 0 });
    expect(card.dimensions.noticed).toEqual({ passed: 0, scored: 0, unjudged: 1 });
    expect(card.dimensions.read_back).toEqual({ passed: 0, scored: 1, unjudged: 0 });
    const judge: DimensionJudge = async () => ({ judged: { noticed: true }, why: [] });
    expect((await scoreRecords([{ scenario: 'pro-work-deadline-in-old-mail', evidence: lazy.record }], judge))[0]!.marks.noticed).toBe('pass');
    await expect(scoreRecords([{ scenario: 'pro-nowhere', evidence: quiet.record }])).rejects.toThrow('names no situation pro-nowhere');
  });

  // A real run carries its own expectations: what needed the owner, and the ids of what it had to read in that run's world.
  it('scores a recorded real run against the expectations it carries', async () => {
    const run = await wake('pro-work-meeting-no-agenda', [search('halden')], sends('Halden asked for the Q4 forecast before 15:00.'));
    const [scored] = await scoreRecords([{ id: 'staging-run-1', evidence: run.record, proactivity: { area: 'work', need: 'the afternoon meeting has no agenda', evidence: ['halden-ask'], check_back: true } }]);
    expect(scored).toMatchObject({ scenario: 'staging-run-1', marks: { read_back: 'pass', acted_or_asked: 'pass', check_back: 'fail', noticed: 'unjudged' } });
  });
});
