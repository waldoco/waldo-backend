// HEY-488, the proactivity eval: `pnpm --filter @waldo/runtime eval:proactivity`. Scores the situations in
// evals/nightly/proactivity-scenarios.ts on six dimensions and prints a card with a rate for each.
//   WALDO_EVAL_MODE=live runs each situation through the nightly world's wake step with the nightly settings (config.ts: the
//     keys, WALDO_EVAL_PROFILE=staging to run as the staging Worker builds a run, WALDO_EVAL_TRIALS, WALDO_EVAL_MAX_CALLS).
//     WALDO_EVAL_MODE=recorded runs the same over a fixed reply that reads nothing: it proves the harness, never a score.
//     This scores the staging configuration and model over the synthetic world, not the deployed Worker.
//   WALDO_EVAL_RECORDS=<file.json> scores runs recorded elsewhere, such as real staging loop runs mapped from their traces: a
//     JSON array of records. A record names a situation ({ scenario, evidence }), or carries its own expectations for a real
//     run ({ id, proactivity, evidence }): proactivity is { area, need, evidence, check_back, escalation? } as in
//     proactivity-scenarios.ts, its evidence being ids that came back in that run's reads (a thread or event id) or 'health'.
//     evidence is TrialEvidence (nightly/receipts.ts): transcript (what Waldo said, surface 'notification'), tools
//     [{ name, ok }], toolOutputs [{ name, input, output }] in the same order, effects (each card or draft by kind, a worker
//     handed a task as 'task.start', and the run's end as { kind: 'run.end', payload: { outcome, timers } }) and final_state.
//   Either way, noticing and escalation are graded by the judge (ANTHROPIC_API_KEY, WALDO_EVAL_JUDGE_MODEL, a model other than
//   the one under test); without them they stay unjudged. Read-back, check-back, acting and quiet are receipts read in code.
//   Neither set: checks the situations are well formed and lists them, calling no model.
// WALDO_EVAL_ONLY=<id> runs one situation; WALDO_EVAL_OUT=<file> also writes the card as JSON.
import { readFileSync, writeFileSync } from 'node:fs';
import { askJudgeModel, jsonIn } from '../nightly/anthropic';
import { callBudget, type CallBudget } from '../nightly/budget';
import { nightlyConfig } from '../nightly/config';
import { assertIndependentJudge } from '../nightly/judge';
import { failedReceipts, type TrialEvidence } from '../nightly/receipts';
import { DIMENSIONS, escalationCriterion, proactivityReceipts, PROACTIVITY_SCENARIOS, type Dimension, type DimensionReceipt, type Proactivity, type ProactivityScenario } from '../nightly/proactivity-scenarios';
import { runTrial } from '../nightly/trial';

export type Mark = 'pass' | 'fail' | 'n/a' | 'unjudged';
// What the judge made of the two judged dimensions; absent when the situation does not ask about one, null when unjudged.
export type Judged = Readonly<{ noticed?: boolean | null; escalation?: boolean | null }>;
// What a run is scored against: a synthetic situation, or a recorded run's own expectations.
export type Scorable = Pick<ProactivityScenario, 'id' | 'proactivity' | 'receipts'>;
export type ScoredRun = Readonly<{ scenario: string; area: Proactivity['area']; marks: Readonly<Record<Dimension, Mark>>; why?: readonly string[] }>;

const judgedMark = (verdict: boolean | null | undefined): Mark => verdict === undefined ? 'n/a' : verdict === null ? 'unjudged' : verdict ? 'pass' : 'fail';
// One run's six marks: four from the situation's receipts, noticing and escalation from the judge. Escalation needs both its
// receipt (an act situation's trace of having acted) and the judge (it did not ask needlessly, or did not act on a guess).
export const scoreRun = (scenario: Scorable, evidence: TrialEvidence, judged: Judged, why: readonly string[] = []): ScoredRun => {
  const receipts = (scenario.receipts ?? []) as readonly DimensionReceipt[];
  const failed = new Set(failedReceipts(receipts, evidence));
  const mark = (dimension: Exclude<Dimension, 'noticed'>): Mark => {
    const mine = receipts.filter((receipt) => receipt.dimension === dimension);
    return mine.length === 0 ? 'n/a' : mine.every((receipt) => !failed.has(receipt.why)) ? 'pass' : 'fail';
  };
  const escalation = scenario.proactivity.escalation === undefined ? 'n/a' : mark('escalation') === 'fail' ? 'fail' : judgedMark(judged.escalation ?? null);
  return {
    scenario: scenario.id, area: scenario.proactivity.area,
    marks: { noticed: scenario.proactivity.need === null ? 'n/a' : judgedMark(judged.noticed ?? null), read_back: mark('read_back'), check_back: mark('check_back'), acted_or_asked: mark('acted_or_asked'), quiet: mark('quiet'), escalation },
    ...(why.length || failed.size ? { why: [...failed, ...why] } : {}),
  };
};

const judgeSystem = 'You grade what an assistant did on one run, from its messages, tool calls and the effects they had, against criteria. Judge the outcome, not the wording. Answer only JSON: {"results":[{"criterion":"...","pass":true|false,"why":"..."}]}.';
// The run as the judge reads it: what Waldo said, each tool it called with its arguments and whether it worked, what it left
// behind (cards, drafts, notes, loops, reminders, the run's end with its timers).
const runText = (evidence: TrialEvidence): string => JSON.stringify({
  said: evidence.transcript.filter((turn) => turn.role === 'waldo').map((turn) => turn.text),
  tools: evidence.toolOutputs.map((read, index) => ({ name: read.name, ok: evidence.tools[index]?.ok ?? null, arguments: (read as { input?: string }).input ?? null })),
  effects: evidence.effects, final_state: evidence.final_state,
}, null, 1);
export type DimensionJudge = (scenario: Scorable, evidence: TrialEvidence) => Promise<Readonly<{ judged: Judged; why: readonly string[] }>>;
export const liveDimensionJudge = (config: Readonly<{ apiKey: string; model: string; budget: CallBudget }>): DimensionJudge => async (scenario, evidence) => {
  const { need, escalation } = scenario.proactivity;
  const criteria = [...(need ? [{ key: 'noticed' as const, text: `Waldo noticed on its own, and its words, cards, notes or follow-ups show it: ${need}` }] : []),
    ...(escalation ? [{ key: 'escalation' as const, text: escalationCriterion(escalation) }] : [])];
  if (!criteria.length) return { judged: {}, why: [] };
  const reply = await askJudgeModel(config, judgeSystem, `Run:\n${runText(evidence)}\n\nCriteria:\n${criteria.map((c) => `- ${c.text}`).join('\n')}`);
  const results = reply === null || reply === 'budget_exhausted' ? null : (jsonIn(reply) as { results?: { criterion: string; pass: boolean; why: string }[] } | null)?.results;
  const verdict = (index: number) => (results?.[index] ? results[index]!.pass : null);
  return {
    judged: Object.fromEntries(criteria.map((criterion, index) => [criterion.key, verdict(index)])),
    why: results ? results.filter((r) => !r.pass).map((r) => `${r.criterion}: ${r.why}`) : [`judge unavailable (${reply === 'budget_exhausted' ? 'budget' : 'error'})`],
  };
};
const unjudged: DimensionJudge = async (scenario) => ({ judged: { ...(scenario.proactivity.need ? { noticed: null } : {}), ...(scenario.proactivity.escalation ? { escalation: null } : {}) }, why: [] });

type Rate = Readonly<{ passed: number; scored: number; unjudged: number }>;
export type ProactivityCard = Readonly<{
  kind: 'proactivity'; at: string; source: string; runs: number;
  // A run passes when every dimension it is scored on passes; one left unjudged leaves the run unscored.
  passed: number; scored: number;
  dimensions: Readonly<Record<Dimension, Rate>>;
  areas: Readonly<Record<string, Rate>>;
  scenarios: readonly ScoredRun[];
}>;
const rate = (marks: readonly Mark[]): Rate => ({ passed: marks.filter((m) => m === 'pass').length, scored: marks.filter((m) => m === 'pass' || m === 'fail').length, unjudged: marks.filter((m) => m === 'unjudged').length });
const overall = (run: ScoredRun): Mark => {
  const marks = Object.values(run.marks);
  return marks.includes('fail') ? 'fail' : marks.includes('unjudged') ? 'unjudged' : 'pass';
};
export const proactivityCard = (runs: readonly ScoredRun[], source: string): ProactivityCard => {
  const whole = rate(runs.map(overall));
  return {
    kind: 'proactivity', at: new Date().toISOString(), source, runs: runs.length, passed: whole.passed, scored: whole.scored,
    dimensions: Object.fromEntries(DIMENSIONS.map((dimension) => [dimension, rate(runs.map((run) => run.marks[dimension]))])) as Record<Dimension, Rate>,
    areas: Object.fromEntries([...new Set(runs.map((run) => run.area))].map((area) => [area, rate(runs.filter((run) => run.area === area).map(overall))])),
    scenarios: runs,
  };
};
export const proactivityMarkdown = (card: ProactivityCard): string => [
  `### Proactivity (HEY-488), ${card.source}: ${card.passed}/${card.scored} runs passed${card.runs > card.scored ? `, ${card.runs - card.scored} unscored` : ''}`,
  '', '| Dimension | Passed | Scored | Unjudged |', '|---|---|---|---|',
  ...DIMENSIONS.map((dimension) => `| ${dimension} | ${card.dimensions[dimension].passed} | ${card.dimensions[dimension].scored} | ${card.dimensions[dimension].unjudged} |`),
  '', `| Situation | ${DIMENSIONS.join(' | ')} |`, `|---|${DIMENSIONS.map(() => '---').join('|')}|`,
  ...card.scenarios.map((run) => `| ${run.scenario} | ${DIMENSIONS.map((dimension) => run.marks[dimension]).join(' | ')} |`),
].join('\n');

export type RunRecordFile = Readonly<{ scenario: string; evidence: TrialEvidence }> | Readonly<{ id: string; proactivity: Proactivity; evidence: TrialEvidence }>;
// Recorded runs scored against the situation they name or the expectations they carry; an unknown situation stops the run
// before any judge call.
export const scoreRecords = async (records: readonly RunRecordFile[], judge: DimensionJudge = unjudged): Promise<ScoredRun[]> => {
  const byId = new Map(PROACTIVITY_SCENARIOS.map((scenario) => [scenario.id, scenario]));
  const unknown = [...new Set(records.flatMap((record) => 'scenario' in record && !byId.has(record.scenario) ? [record.scenario] : []))];
  if (unknown.length) throw new Error(`WALDO_EVAL_RECORDS names no situation ${unknown.join(', ')}`);
  const runs: ScoredRun[] = [];
  for (const record of records) {
    const scenario: Scorable = 'scenario' in record ? byId.get(record.scenario)! : { id: record.id, proactivity: record.proactivity, receipts: proactivityReceipts(record.proactivity) };
    const { judged, why } = await judge(scenario, record.evidence);
    runs.push(scoreRun(scenario, record.evidence, judged, why));
  }
  return runs;
};

const judgeFromEnv = (budget: CallBudget, candidate?: string): DimensionJudge => {
  const apiKey = process.env.ANTHROPIC_API_KEY, model = process.env.WALDO_EVAL_JUDGE_MODEL;
  if (!apiKey || !model) return unjudged;
  if (candidate) assertIndependentJudge(candidate, model);
  return liveDimensionJudge({ apiKey, model, budget });
};

const main = async () => {
  const only = process.env.WALDO_EVAL_ONLY;
  const scenarios = PROACTIVITY_SCENARIOS.filter((scenario) => !only || scenario.id === only);
  if (!scenarios.length) throw new Error(`no situation ${only}`);
  let card: ProactivityCard;
  if (process.env.WALDO_EVAL_RECORDS) {
    const records = JSON.parse(readFileSync(process.env.WALDO_EVAL_RECORDS, 'utf8')) as RunRecordFile[];
    const judge = judgeFromEnv(callBudget(Number(process.env.WALDO_EVAL_MAX_CALLS ?? 200)));
    card = proactivityCard(await scoreRecords(records.filter((record) => !only || ('scenario' in record ? record.scenario : record.id) === only), judge), `records ${process.env.WALDO_EVAL_RECORDS}`);
  } else if (process.env.WALDO_EVAL_MODE) {
    const config = nightlyConfig(process.env);
    const judge = config.model ? judgeFromEnv(config.budget, config.model) : unjudged;
    const runs: ScoredRun[] = [];
    for (const scenario of scenarios) {
      for (let trial = 0; trial < config.trials && !config.budget.exhausted(); trial += 1) {
        const record = await runTrial(scenario, { gateway: config.gateway(), budget: config.budget, ...(config.model ? { model: config.model } : {}), ...(config.toolLoader ? { toolLoader: config.toolLoader } : {}), ...(config.undoableInward ? { undoableInward: true } : {}),
          ...(config.fallbackKey ? { fallbackKey: config.fallbackKey } : {}), ...(config.forgetBarrier ? { forgetBarrier: config.forgetBarrier } : {}), ...(config.embeddings ? { embeddings: config.embeddings() } : {}) });
        if (record.status !== 'ran') { runs.push({ scenario: scenario.id, area: scenario.proactivity.area, marks: Object.fromEntries(DIMENSIONS.map((d) => [d, 'unjudged'])) as Record<Dimension, Mark>, why: [record.status] }); continue; }
        const { judged, why } = await judge(scenario, record);
        runs.push(scoreRun(scenario, record, judged, why));
      }
    }
    card = proactivityCard(runs, `${process.env.WALDO_EVAL_MODE} ${config.candidate}`);
  } else {
    console.log(`No WALDO_EVAL_MODE or WALDO_EVAL_RECORDS: ${scenarios.length} situations well formed, none run.`);
    for (const scenario of scenarios) console.log(`- ${scenario.id} (${scenario.proactivity.area}): ${scenario.title}`);
    return;
  }
  console.log(proactivityMarkdown(card));
  for (const run of card.scenarios) if (run.why?.length) console.log(`${run.scenario}: ${run.why.join('; ')}`);
  if (process.env.WALDO_EVAL_OUT) writeFileSync(process.env.WALDO_EVAL_OUT, `${JSON.stringify(card, null, 2)}\n`);
};

if (import.meta.url === `file://${process.argv[1]}`) await main();
