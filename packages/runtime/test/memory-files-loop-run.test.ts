import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, TOOL_PERMISSIONS, type LLMToolCall, type TriggerType } from '@waldo/contracts';
import { runToolLoop } from '../src/conversation/tool-loop';
import { memoryFiles } from '../src/memory/memory-files';
import { memoryFilesHandler } from '../src/memory/memory-file-tools';
import { sanitise } from '../src/scribe/sanitiser';
import { zonedMinute } from '../src/tasks/loop-jobs';
import { loopRunTools } from '../src/tasks/loop-run';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { harnessToolLoader, USE_TOOL } from '../src/tools/loader';
import { ensureSchema } from '../src/tracer/schema';

// The one memory_files tool is reachable from a loop run, through use_tool as well as by name. Synthetic owner text.
const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);
const BUDGETS = { profile: 2000, notes: 2000, constellation: 2000, health: 2000, topic: 2000 };
const inObject = <T,>(name: string, work: (sql: SqlStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql); });

describe('the memory files in a loop run', () => {
  it('memory_files is on the loop run\'s list and runs through use_tool as by name', () => inObject('mf-loop-tool', async sql => {
    expect(loopRunTools(false)).toContain('memory_files');
    expect(TOOL_PERMISSIONS.user_message).toContain('memory_files');
    const files = memoryFiles(sql);
    const handler = memoryFilesHandler({ files, budgets: () => BUDGETS, now: () => T0 });
    const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
    const ctx: ToolDispatcherContext = { authenticatedUserId: 'owner-1', trigger: 'user_message' as TriggerType, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null,
      sanitise, hasApproval: () => true, turnId: 'loop_1', egressAllowlist: [], session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: T0 }) };
    const call = (id: string, name: string, args: unknown): LLMToolCall => ({ call_id: id, name, arguments: JSON.stringify(args) });
    const script = [[call('c1', USE_TOOL, { name: 'memory_files', arguments: { command: 'write', path: 'notes', read_revision: 0, content: 'Watching the lease reply.', reason: 'first notes' } })],
      [call('c2', 'memory_files', { command: 'view', path: 'notes' })]];
    const events: Array<{ name: string; ok: boolean }> = [];
    let round = 0;
    await runToolLoop({ handlers: [handler] as never, ctx, maxSteps: 6, loader: tools => harnessToolLoader(tools), onTool: event => events.push({ name: event.call.name, ok: event.ok }),
      step: async () => (round < script.length ? { text: '', tool_calls: script[round++]! } : { text: 'Done.' }) });
    expect(events.every(event => event.ok)).toBe(true);
    expect(files.read('notes')).toMatchObject({ revision: 1, lines: [{ text: 'Watching the lease reply.', by: 'waldo' }] });
  }));
});
