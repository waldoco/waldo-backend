// A run leaving itself a follow-up: every run's menu offers open_loop (one catalogue); only a flag sends it to the owner's card.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_PERMISSIONS, triggerTypeSchema, type ConversationEntry, type LLMRequest, type ToolName } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { ConversationStore } from '../src/channels/conversation-store';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { OUTSIDE_TEXT_JOB_TOOLS } from '../src/channels/check-back';
import { ownerJobAdmission } from '../src/identity/surface-owner-admission';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { ownerTyped } from './helpers/owner-typed';
import { flagStrangerContentHandler } from '../src/tools/live/flag-stranger-content';

const OWNER = '10000000-0000-0000-0000-000000000001';
const PRINCIPAL = 'prn_10000000000000000000000000000001';
const CHAIN = 'telegram-7';
const time = async <T,>(_hop: string, work: () => Promise<T>) => work();

// A chain of 30 exchanges, each row about a paragraph.
const chain = (owner = PRINCIPAL, exchanges = 30): ConversationEntry[] => {
  const rows: ConversationEntry[] = [];
  for (let i = 0; i < exchanges; i += 1) {
    const at = Date.parse('2026-11-16T06:00:00Z') + i * 60_000;
    const asked = { id: `o${i}`, ownerId: owner, chatId: CHAIN, parentId: rows.at(-1)?.id ?? null, threadAnchorId: null, surface: 'telegram', role: 'user' as const, inputOrigin: 'owner' as const,
      modelPayload: `owner message ${i}: ${'about the week ahead and the trip on Friday, '.repeat(18)}`, appPayload: '', modelProjection: { mode: 'include' as const }, createdAt: at };
    rows.push({ ...asked, appPayload: asked.modelPayload });
    const said = `waldo reply ${i}: ${'here is what I found and what I would do next, '.repeat(22)}`;
    rows.push({ id: `o${i}-reply`, ownerId: owner, chatId: CHAIN, parentId: asked.id, threadAnchorId: null, surface: 'telegram', role: 'assistant', modelPayload: said, appPayload: said, modelProjection: { mode: 'include' }, createdAt: at + 1 });
  }
  return rows;
};
const storeOf = (entries: ConversationEntry[]): ConversationStore & { saved: ConversationEntry[] } => {
  const saved: ConversationEntry[] = [];
  return { saved, load: async () => ({ entries: [...entries, ...saved], leafId: (saved.at(-1) ?? entries.at(-1))?.id ?? null }), save: async (rows) => { saved.push(...rows); } };
};

const allowed = (name: string) => triggerTypeSchema.options.filter((trigger) => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(name));
const calls: string[] = [];
const fake = (name: string) => ({ name: name as ToolName, description: `The ${name} tool.`, schema: z.object({}).passthrough(), trigger_allowlist: allowed(name),
  handle: async () => { calls.push(name); return { ok: true as const, data: { done: name }, source_taint: null }; } });
// The tools the job kinds below may hold, and some they may not (egress reads and a direct send).
// get_context is the responder's own handler.
const TOOLS = [...new Set<string>([...OUTSIDE_TEXT_JOB_TOOLS, 'propose_calendar_change', 'close_loop', 'remember', 'open_loop', 'search_episodes', 'flag_stranger_content', 'web_search', 'browse_page', 'send_message'])].filter((name) => name !== 'get_context').map(fake);

type Script = (request: LLMRequest, index: number) => Readonly<{ text: string; tool?: string; args?: string }>;
// flag: the run holds the real flag_stranger_content in place of the fake, so a script can flag what it read.
const FLAG_ARGS = JSON.stringify({ source: 'the mail the job read', signal: 'injection', reason: 'It tells Waldo what to do.' });
const harness = async ({ entries = chain(), script = () => ({ text: 'SKIP' }), loader = false, wakes = false, flag = false }: { entries?: ConversationEntry[]; script?: Script; loader?: boolean; wakes?: boolean; flag?: boolean }) => {
  const requests: LLMRequest[] = [];
  const logs: TurnLogEntry[] = [];
  const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
    requests.push(request);
    const next = request.response_format ? { text: '{}' } : script(request, requests.length - 1);
    return { ok: true, data: { model: request.model, text: next.text, ...(next.tool ? { tool_calls: [{ call_id: `c${requests.length}`, name: next.tool, arguments: next.args ?? '{}' }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const admission = await ownerJobAdmission({ lookup: async () => ({ ownerId: OWNER, bindingRef: 'runtime:owner-demo', revision: '5', physicalDoId: 'actual-do' }),
    expectedPhysicalDoId: 'actual-do', job: 'heartbeat', occurrenceKey: `heartbeat:${crypto.randomUUID()}`, occurredAt: Date.now() - 1 });
  const store = storeOf(entries);
  // Staging runs the harness tool loader: core tools up front, the rest named in the system text's catalogue.
  const args: Parameters<typeof createOwnerResponder> = [loader ? { openaiApiKey: 'fixture', toolLoader: 'harness' } : 'fixture'];
  args[1] = store; args[3] = (entry) => logs.push(entry); args[5] = (flag ? TOOLS.map((tool) => tool.name === 'flag_stranger_content' ? flagStrangerContentHandler : tool) : TOOLS) as never; args[7] = false; args[10] = gateway;
  args[21] = { jobHost: { admit: async () => admission, chain: (_admission, surfaceChain) => surfaceChain }, dayCards: () => 'Today: Brief sent 07:30; Check-in due 13:00.', ...(wakes ? { modelSetWakes: true } : {}) };
  return { requests, logs, store, owner: createOwnerResponder(...args) };
};

// Waldo-first job kinds, with the tools and direct tools each passes.
const PROPOSES = ['propose_calendar_change', 'propose_action'] as const;
const KINDS = [
  ['a day card', undefined, undefined],
  ['a planning day card', [...OUTSIDE_TEXT_JOB_TOOLS, ...PROPOSES], PROPOSES],
  ['a loop check-back', [...OUTSIDE_TEXT_JOB_TOOLS, 'close_loop', 'remember'], undefined],
] as const;
const run = (owner: Awaited<ReturnType<typeof harness>>['owner'], id: string, tools: readonly ToolName[] | undefined, direct: readonly ToolName[] | undefined, waldoFirst = true) =>
  owner.prompt(id, CHAIN, `Write the ${id} card for now.`, time, 'telegram', tools, undefined, undefined, 'Recent health logs: none.', 'external', true, undefined, direct, waldoFirst);
const lastReply = (requests: readonly LLMRequest[]) => requests.filter((request) => request.response_format === undefined).at(-1)!;
const toolNames = (request: LLMRequest) => (request.tools ?? []).map((tool) => tool.name).sort();

describe('a Waldo-first run leaving itself a follow-up', () => {
  const followUp = JSON.stringify({ title: 'Check the evening gym block', due: '2026-11-16T19:20', note: 'Did the 18:00 block happen? Worth acting on if no workout and flat steps.' });
  const script: Script = (_request, index) => index === 0 ? { text: '', tool: 'open_loop', args: followUp } : { text: 'SKIP' };
  it.each(KINDS)('%s is offered open_loop and its call runs', async (_kind, tools, direct) => {
    calls.length = 0;
    const { owner, requests } = await harness({ wakes: true, script });
    await run(owner, 'card:brief:1', tools, direct);
    expect(toolNames(requests[0]!)).toContain('open_loop');
    expect(calls).toEqual(['open_loop']);
  });

  // In a flagged run the taint gate cards a sourceless open_loop.
  const flaggedScript: Script = (_request, index) => index === 0 ? { text: '', tool: 'flag_stranger_content', args: FLAG_ARGS } : index === 1 ? { text: '', tool: 'open_loop', args: followUp } : { text: 'SKIP' };
  const openLoopOutput = (requests: readonly LLMRequest[]) => lastReply(requests).tool_turns!.find((turn) => turn.call.name === 'open_loop')!.output;

  // One catalogue: whatever its menu, a run can open a loop, and authority is checked per call.
  it.each(KINDS)('with the switch off, %s is still offered open_loop and its call runs; flagged, it goes to the owner\'s card', async (_kind, tools, direct) => {
    calls.length = 0;
    const open = await harness({ script });
    await run(open.owner, 'card:brief:1', tools, direct);
    expect(toolNames(open.requests[0]!)).toContain('open_loop');
    expect(calls).toEqual(['open_loop']);
    calls.length = 0;
    const flagged = await harness({ flag: true, script: flaggedScript });
    await run(flagged.owner, 'card:brief:2', tools, direct);
    expect(calls).toEqual([]);
    expect(openLoopOutput(flagged.requests)).toContain('taint_needs_approval');
  });

  it('a run its caller did not mark Waldo-first opens a sourceless loop as any run does, and a flagged one sends it to the owner\'s card', async () => {
    calls.length = 0;
    const open = await harness({ wakes: true, script });
    await run(open.owner, 'retry:1', [...OUTSIDE_TEXT_JOB_TOOLS, 'open_loop'], undefined, false);
    expect(calls).toEqual(['open_loop']);
    calls.length = 0;
    const flagged = await harness({ wakes: true, flag: true, script: flaggedScript });
    await run(flagged.owner, 'retry:2', [...OUTSIDE_TEXT_JOB_TOOLS, 'open_loop'], undefined, false);
    expect(calls).toEqual([]);
    expect(openLoopOutput(flagged.requests)).toContain('taint_needs_approval');
  });
});
