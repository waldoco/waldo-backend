import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, type ModelName } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { OwnerJobModel } from '../src/channels/owner-turn-envelope';
import { durableConversationStore } from '../src/channels/conversation-store';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import type { RunEffectScope } from '../src/channels/run-effect-scope';

// WALDO_STRONG_ROLES. Before: the nightly memory writer and every background job a caller did not mark run on
// the auxiliary model (Haiku on Claude), and no run asks for more effort than its model's own. After: a run that writes
// memory or decides something runs on the chat model (Sonnet), and a planning run asks the chat model for PLANNING_EFFORT.
// With the switch off nothing moves.
const NO_OPS = '{"add":[],"corrections":[],"retire":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}';
type Seen = Readonly<{ kind: string; model: ModelName; effort?: string }>;

const roles = (strongRoles: boolean) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`strong-roles-${strongRoles}`)), async (_instance, state) => {
  const seen: Seen[] = [];
  const gateway: LLMGatewayAdapter = { async complete({ request }) {
    seen.push({ kind: request.response_format?.name ?? 'reply', model: request.model, ...(request.reasoning_effort ? { effort: request.reasoning_effort } : {}) });
    const text = request.response_format?.name === 'claim_ops' ? NO_OPS : request.response_format ? '{}' : 'Nothing to add.';
    return { ok: true as const, data: { model: request.model, text, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const memory = claimStore(state.storage.sql, (work) => state.storage.transactionSync(work));
  const access = { openaiApiKey: '', anthropicApiKey: 'sk-ant-api03-synthetic-fixture-0000000000000000000000', primary: 'anthropic' as const, ...(strongRoles ? { strongRoles } : {}) };
  const responder = createOwnerResponder(access, durableConversationStore(state.storage), memory, undefined, undefined, [], undefined, false, undefined, undefined, gateway);
  const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();
  const job = async (kind: string, ownerModel: OwnerJobModel | undefined, decision?: Readonly<{ name: string; schema: Record<string, unknown> }>) => {
    const before = seen.length;
    await responder.prompt(`job-${kind}`, 'owner', `A ${kind} job.`, timer, undefined, [], async () => {}, decision, undefined, undefined, ownerModel).catch(() => '');
    return seen.slice(before).map((call) => ({ ...call, kind }));
  };
  await responder.consolidate('nightly-1', 'owner: I moved to Lisbon.');
  await responder.outcomeClaims!('outcomes-1', '[2030-03-03T07:00] Waldo suggested: Add a 07:00 run\n[2030-03-03T09:00] Then the owner declined it.', { health: true, body: false, outside: false });
  const prep = await job('meeting_prep', 'decides', { name: 'calendar_prep', schema: { type: 'object' } });
  const plan = await job('day_card', 'plans');
  const unmarked = await job('unmarked', undefined);
  const late = await job('late_answer', true);
  return [...seen.filter((call) => call.kind === 'claim_ops' || call.kind === 'source_claims'), ...prep, ...plan, ...unmarked, ...late];
});

it('with the switch off, memory and deciding jobs stay on the auxiliary model at its own effort', async () => {
  expect(await roles(false)).toEqual([
    { kind: 'claim_ops', model: ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, effort: 'low' },
    { kind: 'source_claims', model: ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, effort: 'low' },
    { kind: 'meeting_prep', model: ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, effort: 'low' },
    { kind: 'day_card', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'medium' },
    { kind: 'unmarked', model: ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, effort: 'low' },
    { kind: 'late_answer', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'medium' },
  ]);
});

it('with the switch on, memory and deciding jobs move to the chat model, and planning runs ask it for high effort', async () => {
  expect(await roles(true)).toEqual([
    { kind: 'claim_ops', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'medium' },
    { kind: 'source_claims', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'medium' },
    { kind: 'meeting_prep', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'medium' },
    { kind: 'day_card', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'high' },
    { kind: 'unmarked', model: ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, effort: 'low' },
    { kind: 'late_answer', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, effort: 'medium' },
  ]);
});

// A loop run carries the effort Waldo set for it on its run scope: its calls on the chat model ask for it, and the next run
// without one asks for what it did before, whichever way the switch is set.
const runAt = (strongRoles: boolean) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`run-effort-${strongRoles}`)), async (_instance, state) => {
  const seen: string[] = [];
  const gateway: LLMGatewayAdapter = { async complete({ request }) {
    seen.push(`${request.model}:${request.reasoning_effort ?? 'none'}`);
    return { ok: true as const, data: { model: request.model, text: 'Nothing to add.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const memory = claimStore(state.storage.sql, (work) => state.storage.transactionSync(work));
  const access = { openaiApiKey: '', anthropicApiKey: 'sk-ant-api03-synthetic-fixture-0000000000000000000000', primary: 'anthropic' as const, ...(strongRoles ? { strongRoles } : {}) };
  const responder = createOwnerResponder(access, durableConversationStore(state.storage), memory, undefined, undefined, [], undefined, false, undefined, undefined, gateway);
  const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();
  const scope = (effort?: 'low' | 'high'): RunEffectScope => ({ runId: crypto.randomUUID(), attempt: 'a-1', deadline: Date.now() + 60_000, signal: new AbortController().signal,
    admit: () => {}, commit: work => work(), ...(effort ? { effort } : {}) });
  const run = async (id: string, effort?: 'low' | 'high') => {
    await responder.prompt(id, 'owner', 'A loop run.', timer, undefined, [], async () => {}, undefined, undefined, 'external', 'plans', undefined, undefined, true, undefined, undefined, scope(effort)).catch(() => '');
  };
  await run('loop-low', 'low');
  await run('loop-default');
  await run('loop-high', 'high');
  await run('loop-default-2');
  return seen;
});

it('a loop run asks the chat model for the effort Waldo set for it, and the run after it asks for its default again', async () => {
  const sonnet = ANTHROPIC_CLAUDE_SONNET_5_5_MODEL;
  expect(await runAt(false)).toEqual([`${sonnet}:low`, `${sonnet}:medium`, `${sonnet}:high`, `${sonnet}:medium`]);
  expect(await runAt(true)).toEqual([`${sonnet}:low`, `${sonnet}:high`, `${sonnet}:high`, `${sonnet}:high`]);
});
