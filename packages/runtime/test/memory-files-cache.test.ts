import { describe, expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER } from '@waldo/contracts';
import { AnthropicMessagesAdapter, systemPrompt } from '../src/llm/anthropic';
import type { LLMGatewayRequest } from '../src/llm/provider';
import { MEMORY_FILES_LEAD, OWNER_TEXT_LEAD } from '../src/prompt/messaging-behavior';

// MEMORY_FILES on the Anthropic wire: the files stand between the head every owner shares and the owner's own text, with a
// cache marker of their own, so a run that changed no file reads head and files back from cache. The rolling message markers
// drop from three to two, four in all as the API allows. Without files the wire is as before.
const HEAD = 'Shared instructions and catalogue.';
const FILES = `${MEMORY_FILES_LEAD}\n<profile revision="2" tokens="5" budget_tokens="5132">\n[owner] No meetings before 10.\n</profile>`;
const OWNER = `${OWNER_TEXT_LEAD}\nAlways cc Sam.`;
const withFiles = `${HEAD}\n\n${FILES}\n\n${OWNER}`;
const without = `${HEAD}\n\n${OWNER}`;
const EPHEMERAL = { type: 'ephemeral' };

const request = (system: string): LLMGatewayRequest => {
  const step = { provider: ANTHROPIC_PROVIDER, model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, cache: 'anthropic_native' as const };
  const messages = ['one', 'two', 'three', 'four', 'five'].map((content, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, content }));
  return { request: { model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, system, messages, max_tokens: 32, temperature: 0.2 }, route: { trigger: 'user_message', primary: step, fallback: [], floor: 'template' }, step, context: 'full_context', fallback_step: 'configured_model', headers: { 'cf-aig-collect-log-payload': 'false' } };
};
const sent = async (system: string) => {
  const bodies: Array<Record<string, unknown>> = [];
  const adapter = new AnthropicMessagesAdapter({ apiKey: 'test-key', client: { messages: { create: async (body: Record<string, unknown>) => { bodies.push(body); return { id: 'm', type: 'message', role: 'assistant', model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } } } as never });
  await adapter.complete(request(system));
  return bodies[0]!;
};
const markers = (body: Record<string, unknown>) => JSON.stringify(body).split('"cache_control"').length - 1;
const markedMessages = (body: Record<string, unknown>) => (body.messages as Array<{ content: Array<Record<string, unknown>> }>)
  .flatMap((message, index) => message.content.flatMap((block, at) => block.cache_control ? [`${index}.${at}`] : []));

describe('the memory files on the Anthropic wire', () => {
  it('the files get their own cached block between the head and the owner text, and the blocks join to the exact system text', () => {
    const blocks = systemPrompt(withFiles, true, false) as Array<{ text: string; cache_control?: unknown }>;
    expect(blocks.map(block => block.cache_control ?? null)).toEqual([EPHEMERAL, EPHEMERAL, null]);
    expect(blocks.map(block => block.text).join('')).toBe(withFiles);
    expect(blocks[1]!.text.startsWith(`\n\n${MEMORY_FILES_LEAD}`)).toBe(true);
    expect(blocks[2]!.text.startsWith(`\n\n${OWNER_TEXT_LEAD}`)).toBe(true);
    // A scheduled run keeps both an hour, the longer-lived markers ahead of the message ones.
    expect((systemPrompt(withFiles, true, true) as Array<{ cache_control?: unknown }>).slice(0, 2).map(block => block.cache_control)).toEqual([{ type: 'ephemeral', ttl: '1h' }, { type: 'ephemeral', ttl: '1h' }]);
  });

  it('with files, two rolling message markers; four in all', async () => {
    const body = await sent(withFiles);
    expect(markedMessages(body)).toEqual(['3.0', '4.0']);
    expect(markers(body)).toBe(4);
  });

  it('without files, the wire is as before: one system marker and three rolling ones', async () => {
    const body = await sent(without);
    expect(body.system).toEqual([{ type: 'text', text: HEAD, cache_control: EPHEMERAL }, { type: 'text', text: `\n\n${OWNER}` }]);
    expect(markedMessages(body)).toEqual(['2.0', '3.0', '4.0']);
    expect(markers(body)).toBe(4);
  });
});
