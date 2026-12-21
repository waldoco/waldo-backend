import { describe, expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, OPENAI_GPT_6_1_TERRA_MODEL } from '@waldo/contracts';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { modelCost } from '../src/llm/pricing';
import { modelServedLine } from '../src/observability/cost-rollup';

// One model_served line per model call that answered: who served it, for which kind of run, its tokens and cost, and whether
// the route left its first provider or model. Never text, and no owner identity beyond the owner object's name.
const usage = { model: OPENAI_GPT_6_1_TERRA_MODEL, input: 1_000, output: 200, cached: 600, cache_write: 50, web_searches: 0 };
const call = (over: Partial<TurnLogEntry> = {}): TurnLogEntry => ({
  trace: 'loop_0123456789ab', hop: 'llm_reply', ms: 900, ok: true, provider: 'openai', fallback_fired: false, usage, owner: 'owner-do-name',
  owner_id: 'owner-uuid', owner_email: 'owner@example.test', text: { output: 'the reply' } as never, ...over,
});

describe('the model_served line', () => {
  it('names the provider, model, role, cost kind, tokens and cost of a call that answered, and nothing else', () => {
    expect(modelServedLine(call())).toEqual({
      event: 'model_served', owner: 'owner-do-name', trace: 'loop_0123456789ab', provider: 'openai', model: OPENAI_GPT_6_1_TERRA_MODEL,
      role: 'loop', purpose: 'reply', cost_kind: 'proactive', input: 1_000, uncached: 350, output: 200, cached: 600, cache_write: 50, cache_write_5m: 50, cache_write_1h: 0,
      usd: modelCost(usage)!.total, fallback: false,
    });
  });

  it('splits the prompt into cache reads, five-minute writes, hour writes and uncached input, so the trace joins its run start', () => {
    const hourly = { model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, input: 20_000, output: 300, cached: 15_000, cache_write: 4_000, cache_write_1h: 3_000, web_searches: 0 };
    expect(modelServedLine(call({ provider: 'anthropic', usage: hourly }))).toMatchObject({
      trace: 'loop_0123456789ab', input: 20_000, cached: 15_000, cache_write: 4_000, cache_write_5m: 1_000, cache_write_1h: 3_000, uncached: 1_000,
      usd: modelCost(hourly)!.total,
    });
  });

  it('says fallback when the route left its first provider or model', () => {
    expect(modelServedLine(call({ provider: 'anthropic', fallback_fired: true, usage: { ...usage, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL } })))
      .toMatchObject({ provider: 'anthropic', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, fallback: true });
  });

  it('reads the role from the run: an owner chat is a reply, a task worker a worker', () => {
    expect(modelServedLine(call({ trace: 'whatsapp-12' }))).toMatchObject({ role: 'reply' });
    // A side call inside a run names what it was for, so spend can be split by purpose as well as by run.
    expect(modelServedLine(call({ hop: 'llm_memory_note' }))).toMatchObject({ role: 'loop', purpose: 'memory_note' });
    // A reminder the owner set is a run Waldo starts.
    expect(modelServedLine(call({ trace: 'reminder:r1:1797000000000:0', cost_kind: undefined }))).toMatchObject({ role: 'loop', cost_kind: 'proactive' });
    expect(modelServedLine(call({ trace: 'task:job-1:1', hop: 'llm_task', cost_kind: 'worker' }))).toMatchObject({ role: 'worker', cost_kind: 'worker' });
  });

  it('writes nothing for a call that failed, a billed failed attempt, the template floor or a line with no model call', () => {
    expect(modelServedLine(call({ ok: false }))).toBeNull();
    expect(modelServedLine(call({ hop: 'llm_reply_attempt', ok: false }))).toBeNull();
    expect(modelServedLine(call({ usage: undefined, code: 'template_floor' }))).toBeNull();
    expect(modelServedLine(call({ hop: 'run_end', usage: undefined }))).toBeNull();
  });
});
