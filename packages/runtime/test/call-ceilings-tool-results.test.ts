import { ownerTyped } from './helpers/owner-typed';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { readThreadArgsSchema, triggerTypeSchema, TOOL_PERMISSIONS, type LLMToolTurn, type ToolName } from '@waldo/contracts';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { TOOL_OUTPUT_LIMIT } from '../src/conversation/tool-loop';
import { contextBudget, type ContextBudget } from '../src/conversation/context-budget';
import { WORKERS_AI_GEMMA_4_26B_MODEL } from '@waldo/contracts';

// An owner turn whose message is long reads one long thread after another, through the real responder. With
// WALDO_CALL_CEILINGS, once the results would carry the call past the model's usable window, every result but the newest is
// cleared; without it the turn halves its results as before, later and less. The model here has a small window, so a dozen
// long reads reach it.
const allowed = (name: ToolName) => triggerTypeSchema.options.filter(trigger => TOOL_PERMISSIONS[trigger].includes(name));
const ROUNDS = 12;
const SMALL = contextBudget({}, WORKERS_AI_GEMMA_4_26B_MODEL);

const clearingIn = (callCeilings: ContextBudget | undefined) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`call-ceilings-results-${callCeilings?.hardCeilingTokens}`)), async () => {
  const sent: (readonly LLMToolTurn[])[] = [];
  let step = 0;
  const gateway: LLMGatewayAdapter = { async complete(request) {
    const reply = (text: string, call?: { name: string; arguments: string }) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${step}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{}');
    sent.push(request.request.tool_turns ?? []);
    step += 1;
    return step <= ROUNDS ? reply('', { name: 'read_thread', arguments: JSON.stringify({ thread_id: `thread-${step}` }) }) : reply('Read them all.');
  } };
  const mail = { name: 'read_thread' as const, description: 'Read a mail thread.', schema: readThreadArgsSchema, trigger_allowlist: allowed('read_thread'),
    handle: async () => ({ ok: true as const, data: { body: 'y'.repeat(TOOL_OUTPUT_LIMIT - 300) }, source_taint: 'external' as const }) };
  const responder = createOwnerResponder({ openaiApiKey: 'fixture', ...(callCeilings ? { callCeilings } : {}) }, undefined, undefined, undefined, undefined, [mail] as never, undefined, false, undefined, undefined, gateway);
  await responder.respond(ownerTyped({ traceId: `tg-ceiling-${callCeilings?.hardCeilingTokens}`, conversationRef: 'owner', surface: 'telegram', text: `Read every planning thread against these notes. ${'The venue, the caterer and the count all moved this week. '.repeat(3_400)}` }), async (_hop, work) => work());
  const kept = (turns: readonly LLMToolTurn[]) => turns.filter(turn => !turn.output.includes('[cleared: ')).length;
  const firstCleared = sent.find(turns => kept(turns) < turns.length);
  return { firstCleared: firstCleared && kept(firstCleared), at: firstCleared?.length };
});

it('with WALDO_CALL_CEILINGS a long owner turn clears every tool result but the newest at the model\'s window', async () => {
  const ceiling = await clearingIn(SMALL);
  const plain = await clearingIn(undefined);
  expect(ceiling.firstCleared).toBe(1);
  expect(plain.firstCleared).toBeGreaterThan(1);
  expect(ceiling.at!).toBeLessThan(plain.at!);
  // A smaller window clears sooner.
  const lower = await clearingIn({ ...SMALL, hardCeilingTokens: SMALL.hardCeilingTokens - 28_571 });
  expect(lower.firstCleared).toBe(1);
  expect(lower.at!).toBeLessThan(ceiling.at!);
});
