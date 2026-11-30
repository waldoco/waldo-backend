import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, TOOL_PERMISSIONS, type LLMToolCall, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { runToolLoop } from '../src/conversation/tool-loop';
import { TOOL_ARG_SCHEMAS } from '../src/hooks/registry';
import { memoryFiles } from '../src/memory/memory-files';
import { memoryFilesHandler } from '../src/memory/memory-file-tools';
import { sanitise } from '../src/scribe/sanitiser';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { harnessToolLoader, USE_TOOL } from '../src/tools/loader';

// The health fence through the real loop and dispatcher: a health-plane read, called directly or through use_tool, fills the
// run's set at dispatch, and a later memory_files write carrying a value it returned is refused. Synthetic values.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));
const context = (): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null,
  sanitise, hasApproval: () => true, turnId: 'turn-1', egressAllowlist: [],
  session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }),
});
const health: ToolHandler<unknown, unknown, ToolDispatcherContext> = {
  name: 'get_health', description: 'get_health', schema: TOOL_ARG_SCHEMAS.get_health as never, trigger_allowlist: allowlist('get_health'), autonomy_gated: false,
  handle: async () => ({ ok: true, data: { day: '2026-11-30', hrv_ms: 58, resting_hr: 47 }, source_taint: null }),
};
const READ = { signals: ['hrv'], from: '2026-11-30', to: '2026-11-30' };
const call = (id: string, name: string, args: unknown): LLMToolCall => ({ call_id: id, name, arguments: JSON.stringify(args) });
const REWRITE = { command: 'write', path: 'health', read_revision: 0, content: 'HRV held at 58 this week.', reason: 'weekly read' };

describe('the memory-file health fence through the loop', () => {
  for (const routed of [false, true]) {
    it(`a value from get_health${routed ? ' through use_tool' : ''} is refused in a later memory_files write`, () =>
      runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`mf-fence-loop-${routed}`)), async (_i, state) => {
        const files = memoryFiles(state.storage.sql);
        const handlers = [health, memoryFilesHandler({ files, budgets: () => ({ profile: 2000, notes: 2000, constellation: 2000, health: 2000, topic: 2000 }), now: () => 1, ownerStated: () => [] })] as never;
        const script = [[routed ? call('c1', USE_TOOL, { name: 'get_health', arguments: READ }) : call('c1', 'get_health', READ)], [call('c2', 'memory_files', REWRITE)]];
        const events: Array<{ name: string; ok: boolean }> = [];
        let round = 0;
        await runToolLoop({ handlers, ctx: context(), maxSteps: 6, ...(routed ? { loader: (tools) => harnessToolLoader(tools) } : {}),
          onTool: (event) => events.push({ name: event.call.name, ok: event.ok, ...(event.error_code ? { error_code: event.error_code } : {}) } as never),
          step: async () => (round < script.length ? { text: '', tool_calls: script[round++]! } : { text: 'Done.' }) });
        expect(events.map(({ name, ok }) => ({ name, ok }))).toEqual([{ name: 'get_health', ok: true }, { name: 'memory_files', ok: false }]);
        expect(files.read('health').revision).toBe(0);
      }));
  }
});
