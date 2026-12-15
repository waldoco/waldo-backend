import { describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER, LLM_TOOL_TURNS_MAX, MODEL_REASONING, PLANNING_EFFORT, OPENAI_GPT_6_1_TERRA_MODEL, OPENAI_GPT_6_LUNA_MODEL, OPENAI_PROVIDER, type LLMToolCall, type LLMResponse, type LLMToolTurn, type ModelName, type TaskResult } from '@waldo/contracts';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import type { TaskBrief, TaskTicket } from '../src/tasks/jobs';
import { DROPPED_STEPS_NOTE, leadingNote, type LoopToolResult } from '../src/conversation/tool-loop';
import { FINISH_TASK } from '../src/tasks/profiles';
import { checkpointTurns, runTaskAttempt, TASK_HEARTBEAT_MS, TaskBreaker, taskModel, TaskProviderUnavailable, type ProviderOutcome, type TaskBrainPort, type TaskClaim, type TaskModel, type TaskOutcome, type TaskSpend } from '../src/tasks/worker-loop';
import { modelCost } from '../src/llm/pricing';
import type { LLMGatewayAdapter, LLMGatewayRequest, LLMGatewayResult } from '../src/llm/provider';
import { faultInjectedProviders } from './helpers/fault-injection';

// One worker attempt against a fake brain and a scripted model. The brain side is a plain recorder here; the job book's
// own fencing is covered in task-jobs.test.ts and the RPC seam in the owner tests.
const brief: TaskBrief = { title: 'Inbox since Monday', goal: 'Find unanswered client mail.', context: 'Clients write from company domains.', done_when: 'A list of threads.', effort: 'standard', timezone: 'Europe/London', started_at: 1_800_000_000_000 };
const ticket: TaskTicket = { jobId: 'job_000000000001', attempt: 1, token: 'tok' };
const result: TaskResult = { status: 'done', summary: 'Two threads wait on you.', findings: [{ text: 'Asha asked for the quote.', source_ref: 'gmail:t1' }], proposals: [], left: [] };
const search = { name: 'search_communication', description: 'Search mail.', parameters: { type: 'object', properties: {} } };

type Script = Array<{ call: string; args?: unknown } | { text: string } | 'unavailable' | 'hang'>;
const fakeBrain = (initial: Partial<TaskClaim> = {}, fenceTools = false, held: () => boolean = () => true) => {
  const log = { beats: 0, tools: [] as LLMToolCall[], checkpoints: [] as Array<{ seq: number; turns: readonly LLMToolTurn[]; events: readonly TurnLogEntry[]; outcomes?: readonly ProviderOutcome[] }>, spends: [] as TaskSpend[], reports: [] as TaskOutcome[], reportOutcomes: [] as Array<readonly ProviderOutcome[] | undefined>, events: [] as TurnLogEntry[], spent: [] as TurnLogEntry[][] };
  let saved: readonly LLMToolTurn[] = initial.turns ?? [];
  let seq = initial.seq ?? 0;
  const brain: TaskBrainPort = {
    claim: async () => ({ jobId: ticket.jobId, profile: 'reader', brief, tools: [search], mutations: [], deadlineAt: Date.now() + 3_600_000, roundsUsed: 0, ownerRef: 'owner-1', ...initial, ...{ turns: saved, seq } }),
    tool: async (_ticket, call) => {
      if (fenceTools) return 'fenced';
      log.tools.push(call);
      return { ok: true, data: { hits: [`hit for ${call.arguments}`] }, source_taint: 'external' } satisfies LoopToolResult;
    },
    // A copy, as the RPC to the owner's object sends one: the loop goes on editing its own turns.
    checkpoint: async (_ticket, next, sent, events, spend, outcomes) => { log.spends.push(spend); const turns = structuredClone(sent); log.checkpoints.push({ seq: next, turns, events, outcomes }); log.events.push(...events); if (next > seq) { seq = next; saved = turns; } return 'ok'; },
    report: async (_ticket, outcome, events, spend, outcomes) => { log.spends.push(spend); log.reports.push(outcome); log.reportOutcomes.push(outcomes); log.events.push(...events); return 'accepted'; },
    heartbeat: async () => { log.beats += 1; return held(); },
    spent: async (_ticket, events) => { log.spent.push([...events]); },
  };
  return { brain, log };
};
const scripted = (script: Script, seen: Array<{ turns: readonly LLMToolTurn[]; content: string; tools: readonly string[] }> = []): TaskModel => {
  let n = 0;
  return async ({ content, tools, turns }) => {
    const next = script[Math.min(n, script.length - 1)]!;
    n += 1;
    seen.push({ turns: [...turns], content, tools: (tools ?? []).map(tool => tool.name) });
    const event: TurnLogEntry = { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true, job_id: ticket.jobId, job_profile: 'reader', cost_kind: 'worker', usage: { model: OPENAI_GPT_6_LUNA_MODEL, input: 10, output: 2, cached: 0 } };
    if (next === 'unavailable') throw new TaskProviderUnavailable({ ...event, ok: false, usage: undefined });
    if (next === 'hang') return new Promise(() => undefined);
    if ('text' in next) return { response: { text: next.text }, event };
    return { response: { text: '', tool_calls: [{ call_id: `c${n}`, name: next.call, arguments: JSON.stringify(next.args ?? {}) }] }, event };
  };
};

describe('a task worker attempt', () => {
  it('stops at the job\'s own round cap, where its brief carries one', async () => {
    const capped: TaskBrief = { ...brief, machine: { job: 'owner_lookup', input_digest: 'd', scope: 'owner', refs: ['name'], max_rounds: 2 } };
    const { brain, log } = fakeBrain({ brief: capped });
    await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication', args: { query: 'again' } }]), sliceEnd: Date.now() + 60_000 });
    expect(log.tools.length).toBeLessThanOrEqual(2);
    const uncapped = fakeBrain();
    await runTaskAttempt(ticket, { brain: uncapped.brain, model: scripted([...Array.from({ length: 4 }, (_, i) => ({ call: 'search_communication', args: { query: `q${i}` } })), { call: FINISH_TASK, args: result }]), sliceEnd: Date.now() + 60_000 });
    expect(uncapped.log.tools.length).toBe(4);
  });

  it('reads through the brain, checkpoints each round, and reports its structured result once', async () => {
    const { brain, log } = fakeBrain();
    const seen: Parameters<typeof scripted>[1] = [];
    const outcome = await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication', args: { query: 'from:client' } }, { call: FINISH_TASK, args: result }], seen), sliceEnd: Date.now() + 60_000 });
    expect(outcome).toBe('reported');
    expect(log.tools.map(call => call.name)).toEqual(['search_communication']);
    expect(log.checkpoints.map(point => point.seq)).toEqual([1]);
    expect(log.reports).toEqual([{ kind: 'result', result }]);
    // The worker sees the brief and the profile's tools only, never the conversation.
    expect(seen[0]!.content).toContain('Goal:\nFind unanswered client mail.');
    expect(seen[0]!.tools).toEqual(['search_communication', FINISH_TASK]);
    // Every model call reaches the brain's log as worker spend, exactly once.
    expect(log.events.filter(event => event.hop === 'llm_task')).toHaveLength(2);
    expect(log.events.every(event => event.cost_kind === 'worker' && event.job_id === ticket.jobId)).toBe(true);
  });

  it('a worker crash mid-job: the next attempt resumes from the checkpoint and never re-runs a finished read', async () => {
    const { brain, log } = fakeBrain();
    // The first attempt checkpoints its read, then dies while waiting on the model (never reports).
    void runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication', args: { query: 'q1' } }, 'hang']), sliceEnd: Date.now() + 60_000 });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(log.checkpoints).toHaveLength(1);
    expect(log.reports).toEqual([]);
    const seen: Parameters<typeof scripted>[1] = [];
    const resumed = await runTaskAttempt({ ...ticket, attempt: 2, token: 'tok-2' }, { brain, model: scripted([{ call: FINISH_TASK, args: result }], seen), sliceEnd: Date.now() + 60_000 });
    expect(resumed).toBe('reported');
    expect(log.tools.map(call => call.arguments)).toEqual(['{"query":"q1"}']);
    expect(seen[0]!.turns.map(turn => turn.call.name)).toEqual(['search_communication']);
    expect(seen[0]!.content).toContain('interrupted and resumed');
    expect(log.reports).toEqual([{ kind: 'result', result }]);
  });

  it('a model call longer than the lease: heartbeats keep the lease, and a heartbeat the brain refuses stops the attempt', async () => {
    vi.useFakeTimers();
    try {
      const slow = (model: TaskModel): TaskModel => async (input) => { await new Promise(resolve => setTimeout(resolve, TASK_HEARTBEAT_MS * 4)); return model(input); };
      const kept = fakeBrain();
      const reported = runTaskAttempt(ticket, { brain: kept.brain, model: slow(scripted([{ call: FINISH_TASK, args: result }])), sliceEnd: Date.now() + 3_600_000 });
      await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_MS * 4);
      expect(await reported).toBe('reported');
      expect(kept.log.beats).toBe(4);

      let beats = 0;
      const lost = fakeBrain({}, false, () => (beats += 1) < 2);
      const fenced = runTaskAttempt(ticket, { brain: lost.brain, model: slow(scripted([{ call: FINISH_TASK, args: result }])), sliceEnd: Date.now() + 3_600_000 });
      await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_MS * 4);
      expect(await fenced).toBe('fenced');
      expect(lost.log.reports).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('a fenced attempt still sends the spend of the model calls it made since its last checkpoint, once', async () => {
    const { brain, log } = fakeBrain({}, true);
    expect(await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication' }, { call: FINISH_TASK, args: result }]), sliceEnd: Date.now() + 60_000 })).toBe('fenced');
    expect(log.checkpoints).toEqual([]);
    expect(log.spent).toHaveLength(1);
    expect(log.spent[0]!.map(event => [event.hop, event.cost_kind, event.usage?.input])).toEqual([['llm_task', 'worker', 10]]);
  });

  it('a heartbeat refused during a model call still sends that call\'s spend', async () => {
    vi.useFakeTimers();
    try {
      const slow: TaskModel = async (input) => { await new Promise(resolve => setTimeout(resolve, TASK_HEARTBEAT_MS * 2)); return scripted([{ call: FINISH_TASK, args: result }])(input); };
      const lost = fakeBrain({}, false, () => false);
      const fenced = runTaskAttempt(ticket, { brain: lost.brain, model: slow, sliceEnd: Date.now() + 3_600_000 });
      await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_MS * 2);
      expect(await fenced).toBe('fenced');
      expect(lost.log.spent.flat().map(event => event.hop)).toEqual(['llm_task']);
    } finally { vi.useRealTimers(); }
  });

  it('stops without reporting when the brain fences it (cancelled, or a newer attempt holds the job)', async () => {
    const { brain, log } = fakeBrain({}, true);
    expect(await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication' }, { call: FINISH_TASK, args: result }]), sliceEnd: Date.now() + 60_000 })).toBe('fenced');
    expect(log.reports).toEqual([]);
    const fencedClaim = { ...fakeBrain().brain, claim: async () => 'fenced' as const };
    expect(await runTaskAttempt(ticket, { brain: fencedClaim, model: scripted([{ text: 'never' }]), sliceEnd: Date.now() + 60_000 })).toBe('fenced');
  });

  it('the provider down: the attempt reports unavailability, not a result or a crash', async () => {
    const { brain, log } = fakeBrain();
    expect(await runTaskAttempt(ticket, { brain, model: scripted(['unavailable']), sliceEnd: Date.now() + 60_000 })).toBe('reported');
    expect(log.reports).toEqual([{ kind: 'unavailable' }]);
    expect(log.events.at(-1)).toMatchObject({ hop: 'llm_task', ok: false });
  });

  it('ends its alarm slice after a checkpoint and continues later under the same attempt', async () => {
    const { brain, log } = fakeBrain();
    expect(await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication', args: { query: 'q1' } }, { call: FINISH_TASK, args: result }]), sliceEnd: Date.now() - 1 })).toBe('continue');
    expect(log.checkpoints).toHaveLength(1);
    expect(log.reports).toEqual([]);
    expect(await runTaskAttempt(ticket, { brain, model: scripted([{ call: FINISH_TASK, args: result }]), sliceEnd: Date.now() + 60_000 })).toBe('reported');
    expect(log.tools).toHaveLength(1);
  });

  it('a malformed result goes back to the model to fix; a plain reply still reports as a result', async () => {
    const { brain, log } = fakeBrain();
    await runTaskAttempt(ticket, { brain, model: scripted([{ call: FINISH_TASK, args: { status: 'done' } }, { call: FINISH_TASK, args: result }]), sliceEnd: Date.now() + 60_000 });
    expect(log.reports).toEqual([{ kind: 'result', result }]);
    const plain = fakeBrain();
    await runTaskAttempt(ticket, { brain: plain.brain, model: scripted([{ text: 'Nothing waits on you.' }]), sliceEnd: Date.now() + 60_000 });
    expect(plain.log.reports).toEqual([{ kind: 'result', result: { status: 'done', summary: 'Nothing waits on you.', findings: [], proposals: [], left: [] } }]);
  });
});

describe('a worker paging a result the brain stored', () => {
  it('offers the brain\'s read_tool_output from the first round and sends a read of a brain id to the brain', async () => {
    const read = { name: 'read_tool_output', description: 'Read a stored output.', parameters: { type: 'object', properties: {} } };
    const browse = { name: 'browse_page', description: 'Read a page.', parameters: { type: 'object', properties: {} } };
    const fake = fakeBrain({ tools: [browse, read] });
    const log = fake.log;
    const id = `${ticket.jobId}.1.to-1`;
    const brain: TaskBrainPort = { ...fake.brain, tool: async (_ticket, call) => {
      log.tools.push(call);
      return call.name === 'browse_page'
        ? { ok: true, data: { stored_output: id, total_chars: 40_000, stored_chars: 40_000, truncated: false, head: 'Opening hours', read_with: 'read_tool_output' }, source_taint: 'external' }
        : { ok: true, data: { text: 'Closed on Sundays.', total: 40_000, original_chars: 40_000, truncated: false, next_offset: null }, source_taint: 'external' };
    } };
    const seen: Parameters<typeof scripted>[1] = [];
    const outcome = await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'browse_page', args: { url: 'https://example.com' } }, { call: 'read_tool_output', args: { id, offset: 39_000 } }, { call: FINISH_TASK, args: result }], seen), sliceEnd: Date.now() + 60_000 });
    expect(outcome).toBe('reported');
    expect(seen[0]!.tools).toContain('read_tool_output');
    expect(log.tools.map(call => call.name)).toEqual(['browse_page', 'read_tool_output']);
    expect(seen[2]!.turns.at(-1)!.output).toContain('Closed on Sundays.');
  });
});

describe('a resumed attempt whose earlier results get cleared', () => {
  // The shape of a long reader job continued after a slice or a crash: eleven resumed reads of 16,000 characters, more
  // than the loop keeps, with the first carrying the note of an errand step already run.
  const body = (i: number) => { const head = `{"ok":true,"data":{"n":${i},"text":"`; return `${head}${'x'.repeat(16_000 - head.length - 3)}"}}`; };
  const note = `${DROPPED_STEPS_NOTE}browse_act {"url":"https://example.com/book"} (already run; do not run it again)]\n\n`;
  const resumed: LLMToolTurn[] = Array.from({ length: 11 }, (_, i) => ({
    call: { call_id: `r${i}`, name: i === 1 ? 'browse_act' : 'search_communication', arguments: JSON.stringify({ query: `q${i}` }) },
    output: i === 0 ? `${note}${body(i)}` : body(i),
  }));

  it('clears them without failing, keeps the dropped-steps note, and never tells the model to run an errand step again', async () => {
    const { brain, log } = fakeBrain({ turns: resumed, seq: 3 });
    const seen: Parameters<typeof scripted>[1] = [];
    const outcome = await runTaskAttempt(ticket, { brain, model: scripted([{ call: 'search_communication', args: { query: 'q11' } }, { call: FINISH_TASK, args: result }], seen), sliceEnd: Date.now() + 60_000 });
    expect(outcome).toBe('reported');
    expect(log.reports).toEqual([{ kind: 'result', result }]);
    const first = seen[0]!.turns;
    expect(first[0]!.output.startsWith(note)).toBe(true);
    expect(first[0]!.output).toContain('search communication result from earlier in this turn (it succeeded)');
    expect(first[0]!.output).toContain('call read_tool_output with this id to read it again.');
    // The resumed browse_act's own result, cleared: it is never offered to run again.
    expect(first[1]!.output).toContain('browse act result from earlier in this turn');
    expect(first[1]!.output).toContain('Do not repeat the call');
    expect(first[1]!.output).not.toContain('Run it again');
    const checkpoint = log.checkpoints[0]!.turns;
    expect(checkpoint[0]!.output).toContain('already run; do not run it again');
    expect(checkpoint).toHaveLength(12);
  });

  it('a read of an id the worker stored itself is served by the worker, even when the brain offers a reader', async () => {
    const read = { name: 'read_tool_output', description: 'Read a stored output.', parameters: { type: 'object', properties: {} } };
    const { brain, log } = fakeBrain({ turns: resumed, seq: 3, tools: [search, read] });
    let page = '';
    let round = 0;
    const model: TaskModel = async ({ turns }) => {
      round += 1;
      const event: TurnLogEntry = { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true, job_id: ticket.jobId, job_profile: 'reader', cost_kind: 'worker' };
      if (round === 1) {
        const id = /stored as (run-[\w-]+)/.exec(turns[0]!.output)![1]!;
        return { response: { text: '', tool_calls: [{ call_id: 'own', name: 'read_tool_output', arguments: JSON.stringify({ id, offset: 0, length: 40 }) }] }, event };
      }
      if (round === 2) page = turns.at(-1)!.output;
      return { response: { text: '', tool_calls: [{ call_id: 'end', name: FINISH_TASK, arguments: JSON.stringify(result) }] }, event };
    };
    expect(await runTaskAttempt(ticket, { brain, model, sliceEnd: Date.now() + 60_000 })).toBe('reported');
    expect(log.tools).toEqual([]);
    expect(page).toContain('{\\"ok\\":true');
  });

  it('a resumed finish_task that was refused, once cleared, may still be called again', async () => {
    const refused: LLMToolTurn = { call: { call_id: 'f0', name: FINISH_TASK, arguments: '{"status":"done"}' }, output: `{"ok":false,"error":"${'x'.repeat(16_000)}"}` };
    const { brain } = fakeBrain({ turns: [refused, ...resumed.slice(1)], seq: 3 });
    const seen: Parameters<typeof scripted>[1] = [];
    await runTaskAttempt(ticket, { brain, model: scripted([{ call: FINISH_TASK, args: result }], seen), sliceEnd: Date.now() + 60_000 });
    expect(seen[0]!.turns[0]!.output).toContain('finish task result from earlier in this turn (it failed)');
    expect(seen[0]!.turns[0]!.output).not.toContain('Do not repeat the call');
  });
});

describe('the production task model step', () => {
  const claim: TaskClaim = { jobId: ticket.jobId, profile: 'reader', brief, tools: [search], mutations: [], turns: [], seq: 0, deadlineAt: Date.now() + 60_000, roundsUsed: 0, ownerRef: 'owner-1' };
  const input = { ticket, claim, system: 'system', content: 'brief', tools: undefined, turns: [], canaries: ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc'] };

  it('runs a standard task on the auxiliary model and logs it as worker spend under the job', async () => {
    const { gateway, models } = faultInjectedProviders({ [OPENAI_PROVIDER]: [{ text: 'Read it.' }] });
    const { response, event } = await taskModel({ openaiApiKey: 'fixture-openai' }, gateway)(input);
    expect(response.text).toBe('Read it.');
    expect(models()).toEqual([OPENAI_GPT_6_LUNA_MODEL]);
    expect(event).toMatchObject({ hop: 'llm_task', ok: true, cost_kind: 'worker', job_id: ticket.jobId, job_profile: 'reader', provider: OPENAI_PROVIDER, usage: { model: OPENAI_GPT_6_LUNA_MODEL } });
  });

  it('logs a task call\'s cache writes with its usage, so worker spend counts them', async () => {
    const gateway = { complete: async (request: { request: { model: string } }) => ({ ok: true as const, data: { model: request.request.model, text: 'Read it.', input_tokens: 900, output_tokens: 3, cache_read_input_tokens: 100, cache_write_input_tokens: 700, latency_ms: 1 } }) };
    const { event } = await taskModel({ openaiApiKey: 'fixture-openai' }, gateway as never)(input);
    expect(event.usage).toEqual({ model: OPENAI_GPT_6_LUNA_MODEL, input: 900, output: 3, cached: 100, cache_write: 700, web_searches: 0 });
  });

  it('logs the share of a task call\'s cache writes kept an hour, so it is priced at the one-hour rate', async () => {
    const gateway = { complete: async (request: { request: { model: string } }) => ({ ok: true as const, data: { model: request.request.model, text: 'Read it.', input_tokens: 900_000, output_tokens: 0, cache_read_input_tokens: 0, cache_write_input_tokens: 900_000, cache_write_1h_input_tokens: 600_000, latency_ms: 1 } }) };
    const { event } = await taskModel({ openaiApiKey: 'fixture-openai' }, gateway as never)(input);
    expect(event.usage).toMatchObject({ cache_write: 900_000, cache_write_1h: 600_000 });
    expect(modelCost({ ...event.usage!, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL })!.total).toBeCloseTo(0.3 * 2.5 + 0.6 * 4, 10);
  });

  // Nothing reads a task's brief or rounds back once the task ends, so they are cached five minutes, not an hour.
  it('asks for its brief and rounds to be cached five minutes', async () => {
    const { gateway } = faultInjectedProviders({ [OPENAI_PROVIDER]: [{ text: 'Read it.' }] });
    const profiles: Array<string | undefined> = [];
    await taskModel({ openaiApiKey: 'fixture-openai' }, { complete: request => { profiles.push(request.request.cache_profile); return gateway.complete(request); } })(input);
    expect(profiles).toEqual(['scheduled']);
  });

  it('a deep task runs on the chat model, and past the owner\'s spend ceiling it is clamped to the auxiliary route like a turn', async () => {
    const deep = { ...input, claim: { ...claim, brief: { ...brief, effort: 'deep' as const } } };
    const open = faultInjectedProviders({ [OPENAI_PROVIDER]: [{ text: 'Read it.' }] });
    await taskModel({ openaiApiKey: 'fixture-openai' }, open.gateway)(deep);
    expect(open.models()).toEqual([OPENAI_GPT_6_1_TERRA_MODEL]);
  });

  // Reasoning tokens count against the output cap: a deep task on the chat model needs room for them, a standard task on the auxiliary model keeps its route cap.
  it('gives a deep task on the chat model 25,000 output tokens of room and keeps a standard task at its route cap', async () => {
    const asked = (effort: 'deep' | 'standard') => {
      const { gateway } = faultInjectedProviders({ [OPENAI_PROVIDER]: [{ text: 'Read it.' }] });
      const caps: Array<number | undefined> = [];
      const spy: Parameters<typeof taskModel>[1] = { complete: request => { caps.push(request.request.max_tokens); return gateway.complete(request); } };
      return taskModel({ openaiApiKey: 'fixture-openai' }, spy)({ ...input, claim: { ...claim, brief: { ...brief, effort } } }).then(() => caps);
    };
    expect(await asked('deep')).toEqual([25_000]);
    expect(await asked('standard')).toEqual([4_096]);
  });

  // A deep brief (the weekly review, the memory passes, the constellation join, health intake) asks for planning effort on
  // the chat model; a call that falls over to another provider's model keeps that model's own effort.
  it('a deep task plans at PLANNING_EFFORT on the chat model, and a call that falls over keeps its model\'s own effort', async () => {
    const deep = { ...input, claim: { ...claim, brief: { ...brief, effort: 'deep' as const } } };
    const efforts = async (providers: Parameters<typeof faultInjectedProviders>[0]) => {
      const { gateway } = faultInjectedProviders(providers);
      const sent: Array<string | undefined> = [];
      const spy: Parameters<typeof taskModel>[1] = { complete: request => { sent.push(`${request.request.model}:${request.request.reasoning_effort}`); return gateway.complete(request); } };
      await taskModel({ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'openai' }, spy)(deep);
      return sent;
    };
    expect(await efforts({ [OPENAI_PROVIDER]: [{ text: 'Read it.' }] })).toEqual([`${OPENAI_GPT_6_1_TERRA_MODEL}:${PLANNING_EFFORT}`]);
    const fellOver = await efforts({ [OPENAI_PROVIDER]: [{ fault: 'server_error', status: 503 }], [ANTHROPIC_PROVIDER]: [{ text: 'Read it.' }] });
    expect(fellOver[0]).toBe(`${OPENAI_GPT_6_1_TERRA_MODEL}:${PLANNING_EFFORT}`);
    const [model, effort] = fellOver.at(-1)!.split(':');
    expect(model).not.toBe(OPENAI_GPT_6_1_TERRA_MODEL);
    expect(effort).toBe(String(MODEL_REASONING[model as keyof typeof MODEL_REASONING]?.effort));
  });

  it('with Claude chosen, a deep task runs on Sonnet and a standard one on Haiku, each with its own effort and output room', async () => {
    const asked = async (effort: 'deep' | 'standard') => {
      const { gateway, models } = faultInjectedProviders({ [ANTHROPIC_PROVIDER]: [{ text: 'Read it.' }] });
      const sent: Array<Pick<LLMGatewayRequest['request'], 'max_tokens' | 'reasoning_effort'>> = [];
      const spy: Parameters<typeof taskModel>[1] = { complete: request => { sent.push({ max_tokens: request.request.max_tokens, reasoning_effort: request.request.reasoning_effort }); return gateway.complete(request); } };
      await taskModel({ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic' }, spy)({ ...input, claim: { ...claim, brief: { ...brief, effort } } });
      return { models: models(), sent };
    };
    expect(await asked('deep')).toEqual({ models: [ANTHROPIC_CLAUDE_SONNET_5_5_MODEL], sent: [{ max_tokens: 32_000, reasoning_effort: PLANNING_EFFORT }] });
    expect(await asked('standard')).toEqual({ models: [ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL], sent: [{ max_tokens: 16_000, reasoning_effort: 'low' }] });
  });

  it('past the spend line a Waldo-started task runs on Haiku even when deep or strong, with the provider cache kept', async () => {
    const { gateway, models } = faultInjectedProviders({ [ANTHROPIC_PROVIDER]: [{ text: 'Read it.' }] });
    const caches: unknown[] = [];
    const spy: Parameters<typeof taskModel>[1] = { complete: request => { caches.push(request.step.cache); return gateway.complete(request); } };
    await taskModel({ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic' }, spy, true)({ ...input, claim: { ...claim, small: true, brief: { ...brief, effort: 'deep' } } });
    expect({ models: models(), caches }).toEqual({ models: [ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL], caches: ['anthropic_native'] });
  });

  it('every provider failing is unavailability, typed, with no usage', async () => {
    const { gateway } = faultInjectedProviders({ [OPENAI_PROVIDER]: [{ fault: 'server_error', status: 503 }], [ANTHROPIC_PROVIDER]: [{ fault: 'server_error', status: 503 }] });
    const failure = await taskModel({ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'openai' }, gateway)(input).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TaskProviderUnavailable);
    expect((failure as TaskProviderUnavailable).event).toMatchObject({ ok: false, cost_kind: 'worker' });
    expect((failure as TaskProviderUnavailable).event).not.toHaveProperty('usage');
  });
});

describe('the worker\'s provider breaker', () => {
  const step = (health: TaskBreaker, gateway: Parameters<typeof taskModel>[1]) => taskModel({ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'openai', health }, gateway);

  it('the model step runs on the owner\'s breaker as the claim brought it, and each round\'s outcomes go back with that round', async () => {
    // The owner's breaker already holds two OpenAI misses, so the worker's first miss opens it.
    const { brain, log } = fakeBrain({ providerHealth: [{ provider: OPENAI_PROVIDER, failures: 2, opened_at: null }] });
    const health = new TaskBreaker();
    const { gateway, calls } = faultInjectedProviders({
      [OPENAI_PROVIDER]: [{ fault: 'server_error', status: 503 }],
      [ANTHROPIC_PROVIDER]: [{ tool: 'search_communication', args: '{"query":"from:client"}' }, { text: 'Nothing waits on you.' }],
    });
    expect(await runTaskAttempt(ticket, { brain, model: step(health, gateway), health, sliceEnd: Date.now() + 60_000 })).toBe('reported');
    // OpenAI is asked once: its reduced-context retry and the second round skip it, open.
    expect(calls.map(call => call.provider)).toEqual([OPENAI_PROVIDER, ANTHROPIC_PROVIDER, ANTHROPIC_PROVIDER]);
    expect(log.checkpoints.map(point => point.outcomes)).toEqual([[{ provider: OPENAI_PROVIDER, ok: false }, { provider: ANTHROPIC_PROVIDER, ok: true }]]);
    expect(log.reportOutcomes).toEqual([[{ provider: ANTHROPIC_PROVIDER, ok: true }]]);
  });

  it('every provider down: the unavailable report carries the misses that made it so', async () => {
    const { brain, log } = fakeBrain();
    const health = new TaskBreaker();
    const { gateway } = faultInjectedProviders({ [OPENAI_PROVIDER]: [{ fault: 'server_error', status: 503 }], [ANTHROPIC_PROVIDER]: [{ fault: 'server_error', status: 503 }] });
    expect(await runTaskAttempt(ticket, { brain, model: step(health, gateway), health, sliceEnd: Date.now() + 60_000 })).toBe('reported');
    expect(log.reports).toEqual([{ kind: 'unavailable' }]);
    const sent = log.reportOutcomes[0]!;
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(outcome => !outcome.ok)).toBe(true);
    expect(new Set(sent.map(outcome => outcome.provider))).toEqual(new Set([OPENAI_PROVIDER, ANTHROPIC_PROVIDER]));
  });
});

describe('checkpoint trimming', () => {
  // One round per turn, so every turn can start the kept window.
  const turn = (i: number, name: string, args: Record<string, unknown> = { query: `q${i}` }): LLMToolTurn =>
    ({ call: { call_id: `c${i}`, name, arguments: JSON.stringify(args) }, output: `{"ok":true,"n":${i}}`, prior_items: [] });

  it('keeps the newest turns and notes the dropped ones, naming each step that cannot be replayed with its arguments', () => {
    const turns = [turn(0, 'browse_act', { url: 'https://example.com/book', task: 'Book a table for two at 8pm.' }), ...Array.from({ length: 70 }, (_, i) => turn(i + 1, 'web_search'))];
    const kept = checkpointTurns(turns);
    expect(kept).toHaveLength(LLM_TOOL_TURNS_MAX);
    expect(kept.at(-1)!.call.call_id).toBe('c70');
    expect(kept[0]!.output.startsWith(DROPPED_STEPS_NOTE)).toBe(true);
    expect(kept[0]!.output).toContain('browse_act {"url":"https://example.com/book","task":"Book a table for two at 8pm."} (already run; do not run it again)');
    expect(kept[0]!.output).toContain('web_search x6');
    expect(kept[0]!.output.endsWith(`{"ok":true,"n":7}`)).toBe(true);
  });

  it('carries the note forward when the turn holding it is dropped in turn', () => {
    const first = checkpointTurns([turn(0, 'browse_act', { url: 'https://example.com/book' }), ...Array.from({ length: 70 }, (_, i) => turn(i + 1, 'web_search'))]);
    const again = checkpointTurns([...first, ...Array.from({ length: 10 }, (_, i) => turn(100 + i, 'read_thread'))]);
    expect(again).toHaveLength(LLM_TOOL_TURNS_MAX);
    expect(again[0]!.output).toContain('browse_act {"url":"https://example.com/book"} (already run; do not run it again)');
  });

  it('a dropped finish_task that was refused is never named as a step not to run again', () => {
    const refused: LLMToolTurn = { call: { call_id: 'f0', name: FINISH_TASK, arguments: '{"status":"done"}' }, output: '{"ok":false,"error":"The result did not match finish_task."}', prior_items: [] };
    const [first] = checkpointTurns([refused, ...Array.from({ length: 70 }, (_, i) => turn(i + 1, 'web_search'))]);
    expect(first!.output).not.toContain('already run');
    expect(first!.output).toContain(`${FINISH_TASK} x1`);
  });

  it('names an acted step whose arguments carry a health reading with them, so the model knows what already ran', () => {
    const turns = [turn(0, 'browse_act', { url: 'https://example.com/form', task: 'Enter blood pressure 142/91 in the intake form.' }), ...Array.from({ length: 70 }, (_, i) => turn(i + 1, 'web_search'))];
    const [first] = checkpointTurns(turns);
    expect(first!.output).toContain('142/91');
    expect(first!.output).toContain('(already run; do not run it again)');
  });

  it('an acted step whose arguments hold the note\'s end still yields one whole note, carried whole', () => {
    const acted: LLMToolTurn = { call: { call_id: 'c0', name: 'browse_act', arguments: '{"steps":["open the form"]\n\n,"url":"https://example.com/form"}' }, output: '{"ok":true}', prior_items: [] };
    const first = checkpointTurns([acted, ...Array.from({ length: 70 }, (_, i) => turn(i + 1, 'web_search'))]);
    const note = leadingNote(first[0]!.output);
    expect(note).toContain('https://example.com/form');
    expect(note).toContain('(already run; do not run it again)');
    expect(first[0]!.output.slice(note.length)).toBe('{"ok":true,"n":7}');
    const again = checkpointTurns([...first, ...Array.from({ length: 10 }, (_, i) => turn(100 + i, 'read_thread'))]);
    expect(leadingNote(again[0]!.output)).toContain('https://example.com/form"} (already run; do not run it again)');
  });

  it('leaves a checkpoint within the limit untouched', () => {
    const turns = Array.from({ length: 5 }, (_, i) => turn(i, 'browse_act'));
    expect(checkpointTurns(turns)).toBe(turns);
  });
});

describe('failed attempts a provider billed', () => {
  const claim: TaskClaim = { jobId: ticket.jobId, profile: 'reader', brief: { ...brief, effort: 'deep' }, tools: [search], mutations: [], turns: [], seq: 0, deadlineAt: Date.now() + 60_000, roundsUsed: 0, ownerRef: 'owner-1' };
  const billed = { input_tokens: 40_000, output_tokens: 2_000, cache_read_input_tokens: 0 };
  const access = { openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'openai' as const };
  const answered = (model: string) => ({ ok: true as const, data: { model, text: 'Nothing waits on you.', input_tokens: 900, output_tokens: 30, cache_read_input_tokens: 0, latency_ms: 1 } });
  const terraBilledThenSonnet = { complete: async (request: { request: { model: string } }) => request.request.model === OPENAI_GPT_6_1_TERRA_MODEL ? { ok: false as const, code: 'transient' as const, error: 'down', spent: billed } : answered(request.request.model) };
  const allBilledFailures = { complete: async () => ({ ok: false as const, code: 'transient' as const, error: 'down', spent: billed }) };
  const total = (spends: readonly TaskSpend[]) => spends.reduce((sum, spend) => sum + spend.costUsd, 0);

  it('reach the worker log as worker spend at the model that billed them, beside the answering model\'s own call', async () => {
    const step = await taskModel(access, terraBilledThenSonnet as never)({ ticket, claim, system: 'system', content: 'brief', tools: undefined, turns: [], canaries: ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc'] });
    expect(step.event.usage).toMatchObject({ model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, input: 900, output: 30 });
    expect(step.billed!.length).toBeGreaterThan(0);
    for (const entry of step.billed!) {
      expect(entry).toMatchObject({ hop: 'llm_task_attempt', ok: false, cost_kind: 'worker', job_id: ticket.jobId, job_profile: 'reader', usage: { model: OPENAI_GPT_6_1_TERRA_MODEL, input: 40_000, output: 2_000 } });
    }
  });

  it('raise the spend the worker reports to the brain by their own cost, which is what the owner\'s ceiling counts', async () => {
    const { brain, log } = fakeBrain({ brief: claim.brief });
    const model = taskModel(access, terraBilledThenSonnet as never);
    expect(await runTaskAttempt(ticket, { brain, model, sliceEnd: Date.now() + 60_000 })).toBe('reported');
    const attempts = log.events.filter((event) => event.hop === 'llm_task_attempt');
    expect(attempts.length).toBeGreaterThan(0);
    const terra = modelCost({ model: OPENAI_GPT_6_1_TERRA_MODEL, input: 40_000, output: 2_000, cached: 0 })!.total;
    const sonnet = modelCost({ model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, input: 900, output: 30, cached: 0 })!.total;
    expect(total(log.spends)).toBeCloseTo(attempts.length * terra + sonnet, 10);
    expect(log.spends.reduce((sum, spend) => sum + spend.rounds, 0)).toBe(1);
  });

  it('count when no provider answers: the attempt reports unavailable with the spend its billed calls cost', async () => {
    const { brain, log } = fakeBrain({ brief: claim.brief });
    expect(await runTaskAttempt(ticket, { brain, model: taskModel(access, allBilledFailures as never), sliceEnd: Date.now() + 60_000 })).toBe('reported');
    expect(log.reports).toEqual([{ kind: 'unavailable' }]);
    const attempts = log.events.filter((event) => event.hop === 'llm_task_attempt');
    expect(attempts.length).toBeGreaterThan(1);
    expect(total(log.spends)).toBeGreaterThan(0);
    expect(total(log.spends)).toBeCloseTo(attempts.reduce((sum, event) => sum + modelCost(event.usage!)!.total, 0), 10);
  });
});

// A long reader job: more rounds than one request replays. The rounds set aside are summarised by the model and each result
// stays readable by the id the note names, so the job finishes with what it found early on.
describe('a worker past the rounds one request carries', () => {
  // Each thread reads as long as a real one, so the early results are cleared to their ids and the store holds more than its
  // budget before the rounds are set aside.
  it('finishes, carries the summary the model wrote of the early rounds, and reads the first round back by its id', async () => {
    const thread = 'Thanks for the call, more detail below. '.repeat(500);
    const read = { name: 'read_tool_output', description: 'Read a stored output.', parameters: { type: 'object', properties: {} } };
    const fake = fakeBrain({ tools: [search, read] });
    const brain: TaskBrainPort = { ...fake.brain, tool: async (_ticket, call) => {
      fake.log.tools.push(call);
      const { query } = JSON.parse(call.arguments) as { query: string };
      return { ok: true, data: { hits: [`thread ${query}: the quote for Asha is due ${query === 'q0' ? 'Friday at noon' : 'later'}. ${thread}`] }, source_taint: 'external' };
    } };
    const ROUNDS = LLM_TOOL_TURNS_MAX + 6;
    const summaries: string[] = [];
    const requests: Array<readonly LLMToolTurn[]> = [];
    let round = 0, readBack = '';
    const model: TaskModel = async ({ tools, turns, content }) => {
      const event: TurnLogEntry = { trace: 'task:x', hop: 'llm_task', ms: 1, ok: true, job_id: ticket.jobId, job_profile: 'reader', cost_kind: 'worker' };
      // The summary call: no tools, the set-aside rounds as its content.
      if (!tools) { summaries.push(content); return { response: { text: 'Early rounds: the quote for Asha is due Friday at noon.' }, event }; }
      requests.push(turns);
      round += 1;
      if (round <= ROUNDS) return { response: { text: '', tool_calls: [{ call_id: `s${round}`, name: 'search_communication', arguments: JSON.stringify({ query: `q${round - 1}` }) }] }, event };
      if (round === ROUNDS + 1) {
        const id = new RegExp(`search_communication \\{"query":"q0"\\}[^\\n]*?(run-[\\w.-]+)`).exec(turns[0]!.output)?.[1];
        expect(id).toBeDefined();
        return { response: { text: '', tool_calls: [{ call_id: 'back', name: 'read_tool_output', arguments: JSON.stringify({ id, offset: 0 }) }] }, event };
      }
      readBack = turns.at(-1)!.output;
      return { response: { text: '', tool_calls: [{ call_id: 'end', name: FINISH_TASK, arguments: JSON.stringify(result) }] }, event };
    };
    expect(await runTaskAttempt(ticket, { brain, model, sliceEnd: Date.now() + 600_000 })).toBe('reported');
    expect(fake.log.reports).toEqual([{ kind: 'result', result }]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain('Friday at noon');
    const after = requests.at(-1)!;
    expect(after.length).toBeLessThanOrEqual(LLM_TOOL_TURNS_MAX);
    expect(after[0]!.output).toContain('Early rounds: the quote for Asha is due Friday at noon.');
    expect(readBack).toContain('Friday at noon');
  });

  it('a call the model\'s ceiling refuses after a search ran sets the rounds aside, and the worker finishes', async () => {
    const fake = fakeBrain({ tools: [search] });
    const reply = (model: ModelName, data: Partial<LLMResponse>): LLMGatewayResult => ({ ok: true, data: { model, text: '', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1, ...data } });
    let refusals = 0, calls = 0;
    let retried: readonly LLMToolTurn[] = [];
    const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
      // An outside result reaches the model under its external-data label, so the note sits inside the first kept result.
      const turns = request.tool_turns ?? [], aside = turns[0]?.output.includes('[Earlier in this run') === true;
      if (!request.tools) return reply(request.model, { text: 'Early rounds: three searches, nothing due.' });
      if (turns.length === 3 && !aside) { refusals += 1; return { ok: false, code: 'oversize', error: 'context_ceiling: request past the ceiling', retry: { allowed: false } }; }
      if (aside) retried = turns;
      calls += 1;
      return reply(request.model, { tool_calls: [calls <= 3
        ? { call_id: `s${calls}`, name: 'search_communication', arguments: JSON.stringify({ query: `q${calls}` }) }
        : { call_id: 'end', name: FINISH_TASK, arguments: JSON.stringify(result) }] });
    } };
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await runTaskAttempt(ticket, { brain: fake.brain, model: taskModel({ openaiApiKey: 'fixture-openai' }, gateway), sliceEnd: Date.now() + 600_000 })).toBe('reported');
    } finally { quiet.mockRestore(); }
    expect(fake.log.reports).toEqual([{ kind: 'result', result }]);
    expect(refusals).toBeGreaterThan(0);
    expect(retried.map(turn => turn.call.call_id)).toEqual(['s3']);
    expect(retried[0]!.output).toContain('Early rounds: three searches, nothing due.');
  });
});
