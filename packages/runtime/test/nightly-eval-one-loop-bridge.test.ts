import { describe, expect, it } from 'vitest';
import { ONE_LOOP_SCENARIOS } from '../evals/one-loop/scenarios';
import { oneLoopCalls, oneLoopCardMarkdown, oneLoopGate, oneLoopPlan, oneLoopSubset, oneLoopSystemPrompt, runOneLoopPack } from '../evals/one-loop/run';
import { messagingSystemPrompt, MESSAGING_BEHAVIOR } from '../src/prompt/messaging-behavior';
import { loopRunTools } from '../src/tasks/loop-run';
import { CHAT_SAFETY_INSTRUCTION } from '../src/conversation/safety-flag';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { liveRunPlan, workflowPlan } from '../evals/nightly/live-plan';
import { nothingToSend, sends } from './helpers/run-end';

// evals-live.yml runs the tree's nightly planner, `eval:nightly` and report.ts. A subset made only of one-loop pack ids is
// handed to the one-loop runner at each of those three points, so the pack runs on the repository's eval keys with no
// workflow change. Synthetic model replies only.
const ids = ['t1-hello-offers-what-matters', 'p2-light-tomorrow-close'];

describe('one-loop ids through the nightly entry points', () => {
  it('a subset of pack ids is the pack; a nightly subset is not; a subset mixing both is refused before any call', () => {
    // In catalogue order, as the nightly subset is.
    expect(oneLoopSubset(ids.join(','))!.map(s => s.id).sort()).toEqual([...ids].sort());
    expect(oneLoopSubset(` ${ids[0]} `)!.map(s => s.id)).toEqual([ids[0]]);
    for (const spec of [undefined, '', 'all', 'live', NIGHTLY_SCENARIOS[0]!.id]) expect(oneLoopSubset(spec)).toBeNull();
    expect(() => oneLoopSubset(`${ids[0]},${NIGHTLY_SCENARIOS[0]!.id}`)).toThrow(/separately/);
    // The two catalogues never share an id, or a subset could not say which it means.
    const nightly = new Set(NIGHTLY_SCENARIOS.map(s => s.id));
    expect(ONE_LOOP_SCENARIOS.filter(s => nightly.has(s.id))).toEqual([]);
  });

  it('plans one shard, one trial, capped at a model call and a judge call per run plus one per across-check', () => {
    const picked = oneLoopSubset('t4-repeated-ci-alert')!;
    expect(oneLoopCalls(picked)).toBe(3 * 2 + 1);
    expect(oneLoopPlan('t4-repeated-ci-alert', picked)).toEqual({ subset: 't4-repeated-ci-alert', trials: 1, shards: [{ index: 1, shard: '1/1', cap: 7 }] });
    // The workflow's planner takes the pack's plan for pack ids and the nightly plan for anything else.
    expect(workflowPlan('t4-repeated-ci-alert')).toEqual(oneLoopPlan('t4-repeated-ci-alert', picked));
    expect(workflowPlan('live')).toEqual(liveRunPlan('live', NIGHTLY_SCENARIOS));
  });

  it('runs the pack, writes a card per id, and the gate fails the job on any failed id', async () => {
    const reply = (text: string) => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } }));
    const ended = (input: unknown) => new Response(JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'end_run', input }], usage: { input_tokens: 1, output_tokens: 1 } }));
    const fetcher = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { model: string; messages: { content: string }[] };
      if (body.model === 'judge-model') return reply(JSON.stringify({ results: [{ criterion: 'c', pass: true, why: 'fine' }] }));
      // The light day is silent; the hello speaks.
      return ended(body.messages[0]!.content.includes('Hello') ? sends('Your staging deploy failed on the migration.') : nothingToSend('nothing needs them'));
    }) as typeof fetch;
    const card = await runOneLoopPack(oneLoopSubset(ids.join(','))!, { apiKey: 'synthetic', model: 'candidate-model', judgeModel: 'judge-model', maxCalls: 10, fetcher }, ids.join(','));
    expect(card).toMatchObject({ kind: 'one_loop', subset: ids.join(','), passed: 2, total: 2 });
    expect(oneLoopGate(card)).toEqual({ ok: true, failures: [] });
    const markdown = oneLoopCardMarkdown(card);
    for (const id of ids) expect(markdown).toContain(id);
    const failed = { ...card, passed: 1, scenarios: card.scenarios.map((s, i) => i === 0 ? { ...s, pass: false, overall: ['said too much'] } : s) };
    expect(oneLoopGate(failed)).toEqual({ ok: false, failures: [`${card.scenarios[0]!.id}: said too much`] });
    expect(oneLoopCardMarkdown(failed)).toMatch(/fail/);
  });

  it('the judge must differ from the candidate, and the budget stops the run rather than overspend', async () => {
    const picked = oneLoopSubset(ids[0])!;
    await expect(runOneLoopPack(picked, { apiKey: 'synthetic', model: 'same', judgeModel: 'same', maxCalls: 10, fetcher: (async () => new Response('{}')) as typeof fetch }, ids[0]!)).rejects.toThrow();
    const card = await runOneLoopPack(picked, { apiKey: 'synthetic', model: 'candidate-model', judgeModel: 'judge-model', maxCalls: 1,
      fetcher: (async () => new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'end_run', input: sends('Hi.') }], usage: {} }))) as typeof fetch }, ids[0]!);
    expect(card.usage.candidate_calls + card.usage.judge_calls).toBeLessThanOrEqual(1);
    expect(oneLoopGate(card).ok).toBe(false);
  });

  it('grades the prompt staging runs: the live builder over the loop run\'s tools, never the old default text', () => {
    const live = `${messagingSystemPrompt([...loopRunTools(true), 'start_task', 'check_task', 'cancel_task', 'request_phone_sync'], undefined, { toolSearch: 'harness', background: true })}\n\n${CHAT_SAFETY_INSTRUCTION}`;
    expect(oneLoopSystemPrompt()).toBe(live);
    expect(oneLoopSystemPrompt()).not.toBe(MESSAGING_BEHAVIOR);
  });
});
