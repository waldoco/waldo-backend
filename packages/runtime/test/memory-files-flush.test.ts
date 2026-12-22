import { ownerTyped } from './helpers/owner-typed';
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it } from 'vitest';
import { WALDO_CHAT_MODEL } from '@waldo/contracts';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { canonicalOwnerConversationStore } from '../src/conversation/canonical-owner-store';
import { COMPACTION, COMPACTION_INSTRUCTION } from '../src/conversation/compaction';
import { OpenAIResponsesAdapter, type OpenAIResponsesClient } from '../src/llm/openai';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { localTrustedBriefScheduleInput } from '../src/llm/run-loop-adapters';
import { claimStore } from '../src/memory/claims';
import { ownerMemoryFiles } from '../src/memory/memory-file-tools';
import { memoryFiles } from '../src/memory/memory-files';
import { MEMORY_FILES_FLUSH } from '../src/prompt/messaging-behavior';

// Before older chat leaves the model's view, the model reads it with the memory_files tool and keeps in the files what it
// judges worth keeping; then the summary takes the span's place. Synthetic owner text throughout.
const BUDGET = 210;
const defaults = { ...COMPACTION };
afterEach(() => { Object.assign(COMPACTION, defaults); });
const question = (n: number) => `Question ${n}: ${'q'.repeat(90)}`;
const KEPT = 'The owner plans a Pune trip next week.';
const storageOf = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key: string | string[]) => Array.isArray(key) ? new Map(key.filter((one) => data.has(one)).map((one) => [one, data.get(one)])) : data.get(key),
    put: async (entries: Record<string, unknown> | string, value?: unknown) => { if (typeof entries === 'string') data.set(entries, value); else for (const [key, item] of Object.entries(entries)) data.set(key, item); },
    list: async ({ prefix, reverse, limit, end }: { prefix: string; reverse?: boolean; limit?: number; end?: string }) => {
      const rows = [...data].filter(([key]) => key.startsWith(prefix) && (end === undefined || key < end)).sort(([a], [b]) => a.localeCompare(b));
      if (reverse) rows.reverse();
      return new Map(limit ? rows.slice(0, limit) : rows);
    },
  } as unknown as DurableObjectStorage & { data: Map<string, unknown> };
};
const summaryStored = (data: Map<string, unknown>) => [...data.values()].some(value => (value as { role?: string })?.role === 'compaction');

// A model that has saved what it wants to keep may stop there: OpenAI then answers with reasoning alone, no text and no call.
const savedAndSilent = new OpenAIResponsesAdapter({ apiKey: 'fixture-openai', client: { responses: { create: async () => ({ id: 'r', status: 'completed', output_text: '',
  output: [{ type: 'reasoning', summary: [] }], usage: { input_tokens: 1, output_tokens: 1 } }) } } as unknown as OpenAIResponsesClient });

const run = (name: string, flush: 'speaks' | 'silent' | 'fails', check: (seen: Readonly<{ logs: TurnLogEntry[]; flushes: LLMGatewayRequest['request'][]; summaryAtWrite: boolean[]; notes: () => string; data: Map<string, unknown> }>) => void) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    Object.assign(COMPACTION, { enabled: true, budgetTokens: BUDGET, minOwnerRows: 2, minIntervalMs: 0 });
    const sql = state.storage.sql;
    const store = claimStore(sql);
    const files = ownerMemoryFiles(state.storage, store, () => WALDO_CHAT_MODEL);
    const storage = storageOf();
    const logs: TurnLogEntry[] = [], flushes: LLMGatewayRequest['request'][] = [], summaryAtWrite: boolean[] = [];
    const gateway: LLMGatewayAdapter = { async complete(sent) {
      const { request } = sent;
      const done = (text: string, tool_calls?: Array<{ call_id: string; name: string; arguments: string }>) =>
        ({ ok: true as const, data: { model: request.model, text, ...(tool_calls ? { tool_calls } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
      if (request.system?.startsWith(COMPACTION_INSTRUCTION.slice(0, 40))) return done('The owner asked six questions.');
      if (!request.system?.includes(MEMORY_FILES_FLUSH)) return done(request.response_format ? '{}' : 'Noted.');
      flushes.push(request);
      if (flush === 'fails') throw new Error('provider unavailable');
      const turns = request.tool_turns ?? [];
      if (!turns.length) return done('', [{ call_id: 'v1', name: 'memory_files', arguments: JSON.stringify({ command: 'view', path: 'notes' }) }]);
      if (turns.length === 1) {
        const revision = Number(/"revision":(\d+)/.exec(turns[0]!.output)?.[1] ?? 0);
        summaryAtWrite.push(summaryStored(storage.data));
        return done('', [{ call_id: 'w1', name: 'memory_files', arguments: JSON.stringify({ command: 'write', path: 'notes', read_revision: revision, content: KEPT, reason: 'from the chat before it leaves view' }) }]);
      }
      return flush === 'silent' ? savedAndSilent.complete(sent) : done('Kept.');
    } };
    const conversations = canonicalOwnerConversationStore(storage, { invocation: localTrustedBriefScheduleInput().admission as never, assertCurrent: async () => undefined });
    const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture-openai', primary: 'openai', toolLoader: 'harness' } as never, conversations, store];
    args[3] = entry => logs.push(entry);
    args[10] = gateway;
    args[20] = { memoryFiles: files.section, memoryFilesTool: files.handler } as never;
    const responder = createOwnerResponder(...args);
    for (let n = 1; n <= 6; n += 1) await responder.respond(ownerTyped({ traceId: `app-${n}`, conversationRef: 'owner', surface: 'app', text: question(n) }), (_name, work) => work());
    await responder.compactIfDue!('owner');
    check({ logs, flushes, summaryAtWrite, notes: () => memoryFiles(sql).read('notes').lines.map(line => line.text).join('\n'), data: storage.data });
  });

it('the memory files keep what the model judged worth keeping from the span, before its summary is written', async () => {
  await run('memory-files-flush', 'speaks', ({ logs, flushes, summaryAtWrite, notes, data }) => {
    expect(flushes.length).toBeGreaterThan(0);
    // The flush reads the span, and is offered the memory files and nothing else.
    expect(JSON.stringify(flushes[0]!.messages)).toContain(question(1).slice(0, 40));
    expect(flushes[0]!.tools?.map(tool => tool.name)).toEqual(['memory_files']);
    expect(summaryAtWrite).toEqual([false]);
    expect(notes()).toContain(KEPT);
    expect(summaryStored(data)).toBe(true);
    expect(logs.filter(entry => entry.hop === 'compaction').at(-1)).toMatchObject({ ok: true, code: 'compacted' });
  });
});

it('a model that saves and says nothing more has finished: the summary is written, and it is not asked again', async () => {
  await run('memory-files-flush-silent', 'silent', ({ logs, flushes, notes, data }) => {
    expect(notes()).toContain(KEPT);
    expect(summaryStored(data)).toBe(true);
    expect(logs.filter(entry => entry.hop === 'compaction').at(-1)).toMatchObject({ ok: true, code: 'compacted' });
    expect(flushes.filter(request => request.tool_turns?.length === 2)).toHaveLength(1);
  });
});

it('a files step that fails writes no summary, so the span stays in view for the next attempt', async () => {
  await run('memory-files-flush-fails', 'fails', ({ logs, notes, data }) => {
    expect(notes()).not.toContain(KEPT);
    expect(summaryStored(data)).toBe(false);
    expect(logs.filter(entry => entry.hop === 'compaction').at(-1)).toMatchObject({ ok: false, code: 'files_flush_failed' });
  });
});

// A span that may carry someone else's words marks what the flush writes from it as outside; the owner's own span does not.
it.each([[true], [false]] as const)('a span that may carry outside text (%s) marks the line the flush writes', async (outside) => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`memory-files-flush-outside-${outside}`)), async (_instance, state) => {
    const sql = state.storage.sql;
    const files = ownerMemoryFiles(state.storage, claimStore(sql), () => WALDO_CHAT_MODEL);
    const { flushToMemoryFiles } = await import('../src/conversation/files-flush');
    const { buildSessionState } = await import('@waldo/contracts');
    const { sanitise } = await import('../src/scribe/sanitiser');
    const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
    await flushToMemoryFiles({
      handler: files.handler, outside,
      ctx: { authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null, sanitise, hasApproval: () => true, turnId: 'compaction-1',
        session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: Date.now() }) },
      step: async (_tools, turns) => turns.length
        ? { text: 'Kept.' }
        : { text: '', tool_calls: [{ call_id: 'w1', name: 'memory_files', arguments: JSON.stringify({ command: 'write', path: 'notes', read_revision: memoryFiles(sql).read('notes').revision, content: KEPT, reason: 'from the chat' }) }] },
    });
    const line = memoryFiles(sql).read('notes').lines.find(entry => entry.text === KEPT);
    expect(line).toMatchObject({ by: 'waldo', outside });
  });
});
