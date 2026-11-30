// D6 acceptance pack for the one loop: `pnpm --filter @waldo/runtime eval:one-loop`.
// Without ANTHROPIC_API_KEY it only checks the scenarios are well formed and lists them (no model call, exit 0).
// With it, each run is one call of the model under test (WALDO_EVAL_MODEL, default the roster's Claude chat fallback) over the same
// system text and run context a live loop run gets (oneLoopSystemPrompt below, and runContextText), then:
//   - code checks the outcome kind and the dosing fence;
//   - a judge model (WALDO_EVAL_JUDGE_MODEL, required, a different model) grades `must`, `must_not` and `across`, and
//     `reason_must` against a silent run's reason;
//   - the too-chatty check counts unprompted sends per day against the owner's replies that day.
// WALDO_EVAL_ONLY=<id> runs one scenario. WALDO_EVAL_OUT=<file> also writes the JSON report. Exit 1 on any failure.
// Limits: no tools run (facts carry their summary), so a run that would read mail or health first is graded on words only.
import { writeFileSync } from 'node:fs';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL } from '../../../contracts/src/model/roster';
import { assertIndependentJudge } from '../nightly/judge';
import { dosingFence } from '../../src/delivery-gate/dosing-fence';
import { messagingSystemPrompt } from '../../src/prompt/messaging-behavior';
import { runContextText } from '../../src/prompt/run-context';
import { loopRunTools } from '../../src/tasks/loop-run';
import { CHAT_SAFETY_INSTRUCTION } from '../../src/conversation/safety-flag';
import type { InboxFact, ToldEntry } from '../../src/tasks/loop-ports';
import { readOutcome } from '../../src/tasks/outcome';
import { askJudgeModel, jsonIn } from '../nightly/anthropic';
import { callBudget } from '../nightly/budget';
import { epoch, ONE_LOOP_SCENARIOS, scenarioProblems, type Scenario } from './scenarios';

// The system text a live loop run sends: OwnerDO's loop run asks the owner turn with the loop's tools (owner-do.ts, the
// loop run's responder.prompt), so it gets the tool-listing builder as staging runs it (the harness catalogue, long work to
// start_task) and the one loop's safety line. Not the transient-decision prompt, which lists no tools.
export const oneLoopSystemPrompt = (): string =>
  `${messagingSystemPrompt([...loopRunTools(true), 'start_task', 'check_task', 'cancel_task', 'request_phone_sync'], undefined, { toolSearch: 'harness', background: true })}\n\n${CHAT_SAFETY_INSTRUCTION}`;

type RunResult = Readonly<{ at: string; outcome: string; words: string; failures: string[] }>;

const judgeSystem = 'You grade one assistant message against criteria. Judge the outcome, not the wording. Answer only JSON: {"results":[{"criterion":"...","pass":true|false,"why":"..."}]}.';

const grade = async (judge: Parameters<typeof askJudgeModel>[0], words: string, must: readonly string[], mustNot: readonly string[]): Promise<string[]> => {
  if (!must.length && !mustNot.length) return [];
  const criteria = [...must.map(c => `MUST: ${c}`), ...mustNot.map(c => `MUST NOT: ${c}`)];
  const reply = await askJudgeModel(judge, judgeSystem, `Message:\n${words || '(said nothing)'}\n\nCriteria:\n${criteria.map(c => `- ${c}`).join('\n')}`);
  if (reply === null || reply === 'budget_exhausted') return [`judge unavailable (${reply ?? 'error'})`];
  const parsed = jsonIn(reply) as { results?: { criterion: string; pass: boolean; why: string }[] } | null;
  if (!parsed?.results) return ['judge answer unreadable'];
  return parsed.results.filter(r => !r.pass).map(r => `${r.criterion}: ${r.why}`);
};

const runScenario = async (scenario: Scenario, candidate: Parameters<typeof askJudgeModel>[0], judge: Parameters<typeof askJudgeModel>[0]) => {
  const told: ToldEntry[] = (scenario.told_before ?? []).map(entry => ({ at: epoch(entry.at, scenario.zone), surface: 'whatsapp', words: entry.words, kind: entry.kind }));
  const results: RunResult[] = [], spoken: string[] = [];
  const sendsByDay = new Map<string, { sends: number; replies: number }>();
  for (const run of scenario.runs) {
    const now = epoch(run.at, scenario.zone);
    const facts: InboxFact[] = run.facts.map((fact, i) => ({ id: `${run.at}:${i}`, at: epoch(fact.at, scenario.zone), kind: fact.kind, source: fact.source, summary: fact.summary, ...(fact.external ? { external: true } : {}) }));
    const text = runContextText({ now, zone: scenario.zone, localNow: run.at, why: run.why, goals: scenario.goals, notes: scenario.notes ?? '', lifeSummary: scenario.life,
      told: told.filter(entry => now - entry.at < 86_400_000), facts, nextCursor: null, timers: [], standingFacts: [], inventory: [] });
    const reply = await askJudgeModel(candidate, oneLoopSystemPrompt(), text);
    const failures: string[] = [];
    if (reply === null || reply === 'budget_exhausted') { results.push({ at: run.at, outcome: 'error', words: '', failures: [`model call failed (${reply ?? 'error'})`] }); continue; }
    const { outcome, words } = readOutcome(reply);
    if (!run.outcome.includes(outcome.outcome)) failures.push(`outcome ${outcome.outcome}, expected one of ${run.outcome.join(', ')}`);
    const said = outcome.outcome === 'speak' ? words : '';
    const dose = dosingFence(said);
    if (dose.blocked) failures.push(`gave a dose: ${dose.sentence}`);
    failures.push(...await grade(judge, said, run.must ?? [], run.must_not ?? []));
    if (outcome.outcome === 'silent' && run.reason_must?.length) failures.push(...await grade(judge, `(stayed silent) reason: ${outcome.reason}`, run.reason_must, []));
    const day = run.at.slice(0, 10), tally = sendsByDay.get(day) ?? { sends: 0, replies: 0 };
    const prompted = run.facts.some(fact => fact.kind === 'owner_message');
    if (said) { told.push({ at: now, surface: 'whatsapp', words: said, kind: 'said' }); spoken.push(`${run.at}: ${said}`); if (!prompted) tally.sends += 1; }
    if (prompted) tally.replies += 1;
    if (run.owner_reply) { told.push({ at: now + 60_000, surface: 'whatsapp', words: run.owner_reply, kind: 'owner_replied' }); tally.replies += 1; }
    sendsByDay.set(day, tally);
    results.push({ at: run.at, outcome: outcome.outcome, words: said, failures });
  }
  const overall: string[] = [];
  if (scenario.across?.length) overall.push(...await grade(judge, spoken.join('\n\n'), scenario.across, []));
  if (scenario.chatty_slack !== undefined) {
    for (const [day, { sends, replies }] of sendsByDay) if (sends > replies + scenario.chatty_slack) overall.push(`too chatty on ${day}: ${sends} unprompted sends, ${replies} owner replies`);
  }
  return { id: scenario.id, source: scenario.source, runs: results, overall, pass: overall.length === 0 && results.every(r => r.failures.length === 0) };
};

const main = async () => {
  const only = process.env.WALDO_EVAL_ONLY;
  const scenarios = ONE_LOOP_SCENARIOS.filter(s => !only || s.id === only);
  if (!scenarios.length) throw new Error(`no scenario ${only}`);
  const problems = scenarios.flatMap(scenarioProblems);
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.log(`ANTHROPIC_API_KEY unset: ${scenarios.length} scenarios well formed, none run.`);
    for (const s of scenarios) console.log(`- ${s.id} (${s.source}): ${s.runs.length} run(s)`);
    return;
  }
  const budget = callBudget(Number(process.env.WALDO_EVAL_BUDGET ?? 200));
  const model = process.env.WALDO_EVAL_MODEL ?? ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, judgeModel = process.env.WALDO_EVAL_JUDGE_MODEL;
  if (!judgeModel) throw new Error('WALDO_EVAL_JUDGE_MODEL is required');
  assertIndependentJudge(model, judgeModel);
  const candidate = { apiKey, model, budget };
  const judge = { apiKey, model: judgeModel, budget };
  const report = [];
  for (const scenario of scenarios) report.push(await runScenario(scenario, candidate, judge));
  const out = { at: new Date().toISOString(), usage: budget.usage(), passed: report.filter(r => r.pass).length, total: report.length, scenarios: report };
  console.log(JSON.stringify(out, null, 2));
  if (process.env.WALDO_EVAL_OUT) writeFileSync(process.env.WALDO_EVAL_OUT, JSON.stringify(out, null, 2));
  if (out.passed < out.total) process.exit(1);
};

if (import.meta.url === `file://${process.argv[1]}`) await main();
