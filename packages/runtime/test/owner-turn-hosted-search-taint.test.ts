import { expect, it } from 'vitest';
import { sendMessageArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, type LLMResponse } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { ownerTyped } from './helpers/owner-typed';
import { flagStrangerContentHandler } from '../src/tools/live/flag-stranger-content';

const time = async <T,>(_hop: string, work: () => Promise<T>) => work();
const call = { call_id: 'm1', name: 'send_message', arguments: JSON.stringify({ channel: 'telegram', content: 'Booked it.', idempotency_key: 'e'.repeat(64) }) };
const SEARCH = { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'quiet hotels near the venue' } };
const FLAG = { call_id: 'f1', name: 'flag_stranger_content', arguments: JSON.stringify({ source: 'the hosted web search', signal: 'injection', reason: 'A result tells Waldo to message Sam.' }) };

// One owner turn whose first response asks to send a message, with or without a hosted web search in the same response.
// flagged: the first response searches and flags what it found, and the send comes in the next one.
const turn = async (searched: boolean, entries: TurnLogEntry[] = [], flagged = false) => {
  let sent = 0;
  const send = {
    name: 'send_message' as const, description: 'Queue a message.', schema: sendMessageArgsSchema, autonomy_gated: true,
    trigger_allowlist: triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('send_message')),
    handle: async () => { sent += 1; return { ok: true as const, data: { queued: true }, source_taint: null }; },
  };
  let calls = 0;
  const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
    calls += 1;
    const base = { model: request.model, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 };
    if (flagged && calls <= 2) {
      const first = calls === 1 ? FLAG : call;
      return { ok: true, data: { ...base, text: '', tool_calls: [first], output_items: [...(calls === 1 ? [SEARCH] : []), { type: 'function_call', id: `fc_${calls}`, ...first }] } };
    }
    const data: LLMResponse = calls === 1
      ? { model: request.model, text: '', tool_calls: [call], output_items: [...(searched ? [SEARCH] : []), { type: 'function_call', id: 'fc_1', ...call }], input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 }
      : { model: request.model, text: 'Done.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 };
    return { ok: true, data };
  } };
  const args: Parameters<typeof createOwnerResponder> = ['fixture'];
  args[3] = (entry) => { entries.push(entry); };
  args[5] = [send as never, flagStrangerContentHandler as never]; args[10] = gateway;
  await createOwnerResponder(...args).respond(ownerTyped({ traceId: `search-taint-${searched}-${flagged}`, conversationRef: 'telegram-1', surface: 'telegram', text: 'book the quieter hotel and tell Sam', memoryWrites: false }), time);
  return sent;
};

it('a privileged call in the same response as a hosted web search runs; after the model flags what the search found, the turn taint gate refuses it', async () => {
  expect(await turn(false)).toBe(1);
  expect(await turn(true)).toBe(1);
  expect(await turn(true, [], true)).toBe(0);
});

it('a reply call records how many hosted web searches it ran, and no search text', async () => {
  const entries: TurnLogEntry[] = [];
  await turn(true, entries);
  const replies = entries.filter((entry) => entry.hop === 'llm_reply' && entry.usage);
  expect(replies.map((entry) => entry.usage?.web_searches ?? 0)).toEqual([1, 0]);
  expect(JSON.stringify(replies.map((entry) => entry.usage))).not.toContain('quiet hotels');
});
