import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_PERMISSIONS, triggerTypeSchema, type LLMRequest, type ToolName } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { ConversationStore } from '../src/channels/conversation-store';
import { ownerJobAdmission } from '../src/identity/surface-owner-admission';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { ownerTyped } from './helpers/owner-typed';

// A run Waldo starts asks for the scheduled cache shape: the owner's history kept an hour for the next run, its own context
// and rounds five minutes (llm/anthropic.ts). The owner's own turn keeps the chat shape, an hour throughout, since their next
// message reads this one back.
const OWNER = '10000000-0000-0000-0000-000000000001';
const allowed = (name: string) => triggerTypeSchema.options.filter((trigger) => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(name));

const responder = async () => {
  const tools = ['open_loop'].map((name) => ({ name: name as ToolName, description: `The ${name} tool.`, schema: z.object({}).passthrough(), trigger_allowlist: allowed(name), mutates_state: true,
    handle: async () => ({ ok: true as const, data: {}, source_taint: null }) }));
  const requests: LLMRequest[] = [];
  const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
    requests.push(request);
    return { ok: true, data: { model: request.model, text: request.response_format ? '{}' : 'Noted.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const admission = await ownerJobAdmission({ lookup: async () => ({ ownerId: OWNER, bindingRef: 'runtime:owner-demo', revision: '5', physicalDoId: 'actual-do' }),
    expectedPhysicalDoId: 'actual-do', job: 'heartbeat', occurrenceKey: `beat:${crypto.randomUUID()}`, occurredAt: Date.now() - 1 });
  const saved: Parameters<ConversationStore['save']>[0][number][] = [];
  const store: ConversationStore = { load: async () => ({ entries: [...saved], leafId: saved.at(-1)?.id ?? null }), save: async (rows) => { saved.push(...rows); } };
  const args: Parameters<typeof createOwnerResponder> = ['fixture'];
  args[1] = store; args[3] = () => undefined; args[5] = tools as never; args[7] = false; args[10] = gateway;
  args[20] = { jobHost: { admit: async () => admission, chain: (_admission, surfaceChain) => surfaceChain } };
  return { owner: createOwnerResponder(...args), tools, replies: () => requests.filter((request) => request.tools?.length) };
};

describe('the cache shape a run asks for', () => {
  it('a run Waldo starts asks for the scheduled shape', async () => {
    const { owner, tools, replies } = await responder();
    await owner.prompt('beat:1', 'telegram-7', 'Heartbeat: look over the owner\'s day.', async (_hop, work) => work(), 'telegram', tools.map((tool) => tool.name));
    expect(replies().length).toBeGreaterThan(0);
    for (const request of replies()) expect(request.cache_profile).toBe('scheduled');
  });

  it('the owner\'s own turn keeps the chat shape', async () => {
    const { owner, replies } = await responder();
    await owner.respond(ownerTyped({ traceId: 'owner-1', conversationRef: 'telegram-7', surface: 'telegram', text: 'what is on today?', memoryWrites: false }), async (_hop, work) => work());
    expect(replies().length).toBeGreaterThan(0);
    for (const request of replies()) expect(request.cache_profile).toBeUndefined();
  });
});
