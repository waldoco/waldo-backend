// A later turn carries the tool rounds an earlier reply ran, as native blocks on each provider: the call, its result, then
// the reply's words. The rounds ride on the assistant message they belong to (prior_rounds), so a cut that keeps or drops
// whole messages never separates a call from its result.
import { describe, expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER, llmRequestSchema, OPENAI_GPT_6_1_TERRA_MODEL, OPENAI_PROVIDER, type LLMRequest } from '@waldo/contracts';
import { AnthropicMessagesAdapter } from '../src/llm/anthropic';
import { OpenAIResponsesAdapter, type OpenAIResponsesClient } from '../src/llm/openai';
import type { LLMGatewayRequest } from '../src/llm/provider';

const rounds = [
  { call: { call_id: 'call-search', name: 'search_mail', arguments: '{"query":"venue"}' }, output: '{"ok":true,"data":{"messages":[{"message_id":"msg-41","thread_id":"thr-7","subject":"Venue options"}]}}', source_taint: 'external' as const },
  { call: { call_id: 'call-read', name: 'read_thread', arguments: '{"thread_id":"thr-7"}' }, output: '{"ok":true,"data":{"thread_id":"thr-7","body":"Two halls are free."}}', source_taint: 'external' as const },
];
const messages: LLMRequest['messages'] = [
  { role: 'user', content: 'Find the venue mail.' },
  { role: 'assistant', content: 'Found it: two halls are free.', prior_rounds: rounds },
  { role: 'user', content: 'What was the thread id?' },
];
const gateway = (model: LLMRequest['model'], provider: typeof ANTHROPIC_PROVIDER | typeof OPENAI_PROVIDER): LLMGatewayRequest => {
  const step = { provider, model, cache: 'none' as const };
  return { request: { model, system: 'Be concise.', messages, max_tokens: 64, temperature: 0.2 }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } };
};

describe('prior_rounds on the contract', () => {
  it('is an optional, additive field of a history message, without the round\'s provider items', () => {
    expect(llmRequestSchema.safeParse(gateway(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER).request).success).toBe(true);
    expect(llmRequestSchema.safeParse({ ...gateway(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER).request, messages: [{ role: 'user', content: 'hi' }] }).success).toBe(true);
    const withItems = [{ ...messages[0]! }, { ...messages[1]!, prior_rounds: [{ ...rounds[0]!, prior_items: [{ type: 'reasoning' }] }] }, messages[2]!];
    expect(llmRequestSchema.safeParse({ ...gateway(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER).request, messages: withItems }).success).toBe(false);
  });
});

describe('Anthropic', () => {
  it('renders each earlier call as tool_use, its result as tool_result, then the reply', async () => {
    const bodies: Array<{ messages: unknown }> = [];
    const adapter = new AnthropicMessagesAdapter({ apiKey: 'test-key', client: { messages: { create: async (body: { messages: unknown }) => { bodies.push(body); return { id: 'm', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'thr-7' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never });
    await expect(adapter.complete(gateway(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER))).resolves.toMatchObject({ ok: true });
    expect(bodies[0]!.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Find the venue mail.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call-search', name: 'search_mail', input: { query: 'venue' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-search', content: rounds[0]!.output }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call-read', name: 'read_thread', input: { thread_id: 'thr-7' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-read', content: rounds[1]!.output }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Found it: two halls are free.' }] },
      { role: 'user', content: [{ type: 'text', text: 'What was the thread id?' }] },
    ]);
  });
});

describe('OpenAI', () => {
  it('renders each earlier call as function_call and function_call_output items, then the reply', async () => {
    let sent: { input?: unknown } = {};
    const adapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', client: { responses: { create: async (body: { input?: unknown }) => { sent = body; return { id: 'r', output_text: 'thr-7', output: [], usage: { input_tokens: 1, output_tokens: 1 } }; } } } as unknown as OpenAIResponsesClient });
    await expect(adapter.complete(gateway(OPENAI_GPT_6_1_TERRA_MODEL, OPENAI_PROVIDER))).resolves.toMatchObject({ ok: true });
    expect(sent.input).toEqual([
      { role: 'user', content: 'Find the venue mail.' },
      { type: 'function_call', ...rounds[0]!.call },
      { type: 'function_call_output', call_id: 'call-search', output: rounds[0]!.output },
      { type: 'function_call', ...rounds[1]!.call },
      { type: 'function_call_output', call_id: 'call-read', output: rounds[1]!.output },
      { role: 'assistant', content: 'Found it: two halls are free.' },
      { role: 'user', content: 'What was the thread id?' },
    ]);
  });
});
