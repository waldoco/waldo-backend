import { buildSessionState, getContextArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { capToolOutput, runToolLoop, TOOL_OUTPUT_LIMIT } from '../src/conversation/tool-loop';
import { MAX_STORED_ITEM_CHARS, inMemoryToolOutputStore } from '../src/conversation/tool-output-store';
import { resolveRunLoopAdapters } from '../src/llm/run-loop-adapters';
import { readToolOutputHandler } from '../src/tools/read-tool-output';

const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const adapters = resolveRunLoopAdapters({ WALDO_ENV: 'local' });
const ctx = {
  authenticatedUserId: 'owner-1', trigger: 'user_message' as const, canaryTokens: CANARIES,
  sourceTaint: null, toolArgSourceTaint: null,
  sanitise: adapters.safety.sanitise,
  session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: 0 }),
};

describe('tool output offload', () => {
  it('stores oversize outputs and reads ranges back', async () => {
    const store = inMemoryToolOutputStore();
    const big = `head-${'x'.repeat(TOOL_OUTPUT_LIMIT + 5_000)}-tail`;
    const capped = capToolOutput(big, store);
    const id = /stored as (to-\d+)/.exec(capped)?.[1];
    expect(id).toBeDefined();
    expect(capped.length).toBeLessThan(TOOL_OUTPUT_LIMIT);
    const handler = readToolOutputHandler(store);
    const first = await handler.handle({ id: id! });
    expect(first).toMatchObject({ ok: true, data: { total: big.length } });
    const firstData = (first as { data: { text: string; next_offset: number | null } }).data;
    expect(firstData.text).toBe(big.slice(0, 4_000));
    const rest = await handler.handle({ id: id!, offset: firstData.next_offset ?? 0, length: big.length });
    expect(rest).toMatchObject({ ok: true, data: { next_offset: null } });
    expect((rest as { data: { text: string } }).data.text.endsWith('-tail')).toBe(true);
    expect(await handler.handle({ id: 'to-999' })).toMatchObject({ ok: false, code: 'not_found' });
  });

  // Nothing the model asked for is cut: a loop with no store wired (a delegated child, a task worker) keeps one of its own.
  it('a loop with no store wired keeps one: an oversized result is paged through read_tool_output to its last character', async () => {
    const big = `head-${'y'.repeat(TOOL_OUTPUT_LIMIT + 5_000)}-tail`;
    const outputs: string[] = [];
    const text = await runToolLoop({
      handlers: [{
        name: 'get_master_metrics', description: 'Big metrics dump.', schema: getContextArgsSchema,
        trigger_allowlist: triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('get_master_metrics')),
        autonomy_gated: false,
        handle: async () => ({ ok: true as const, data: { rows: big }, source_taint: null }),
      }] as never,
      ctx, maxSteps: 4,
      step: async (tools, turns) => {
        if (turns.length === 0) return { text: '', tool_calls: [{ call_id: 'c1', name: 'get_master_metrics', arguments: '{}' }] };
        outputs.push(turns.at(-1)!.output);
        if (turns.length === 1) {
          expect(tools?.map((tool) => tool.name)).toContain('read_tool_output');
          const id = /(run-[0-9a-f]{8}-to-\d+)/.exec(turns[0]!.output)?.[1];
          return { text: '', tool_calls: [{ call_id: 'c2', name: 'read_tool_output', arguments: JSON.stringify({ id, offset: big.length, length: 4_000 }) }] };
        }
        return { text: 'done' };
      },
    });
    expect(text).toBe('done');
    expect(outputs[0]).not.toContain('[cut:');
    expect(outputs[1]).toContain('-tail');
  });

  it('a task worker\'s loop pages its own oversized result: the read is served by the loop, never sent to the brain', async () => {
    const big = `head-${'w'.repeat(TOOL_OUTPUT_LIMIT + 5_000)}-tail`;
    const sentToBrain: string[] = [];
    const outputs: string[] = [];
    const text = await runToolLoop({
      handlers: [], ctx, maxSteps: 4,
      remote: { tools: [{ name: 'search_web', description: 'Search.', parameters: { type: 'object', properties: {} } }] as never,
        dispatch: async (call) => { sentToBrain.push(call.name); return { ok: true, data: { rows: big } } as never; } },
      step: async (tools, turns) => {
        if (turns.length === 0) {
          expect(tools?.map((tool) => tool.name)).toEqual(['search_web']);
          return { text: '', tool_calls: [{ call_id: 'c1', name: 'search_web', arguments: '{}' }] };
        }
        outputs.push(turns.at(-1)!.output);
        if (turns.length === 1) {
          expect(tools?.map((tool) => tool.name)).toContain('read_tool_output');
          const id = /(run-[0-9a-f]{8}-to-\d+)/.exec(turns[0]!.output)?.[1];
          return { text: '', tool_calls: [{ call_id: 'c2', name: 'read_tool_output', arguments: JSON.stringify({ id, offset: big.length, length: 4_000 }) }] };
        }
        return { text: 'done' };
      },
    });
    expect(text).toBe('done');
    expect(sentToBrain).toEqual(['search_web']);
    // Its checkpoint carries the turn into the next attempt, where this store is gone: the turn keeps the first TOOL_OUTPUT_LIMIT characters.
    expect(outputs[0]!.length).toBeGreaterThan(TOOL_OUTPUT_LIMIT);
    expect(outputs[1]).toContain('-tail');
  });
  it('a resumed worker\'s turn that names an earlier attempt\'s stored id reads as not found, never as this attempt\'s result', async () => {
    const earlier = { call: { call_id: 'r0', name: 'search_web', arguments: '{}' }, output: 'head\n[full output stored as run-to-1: 20000 characters total; call read_tool_output with this id, offset and length to read more]' };
    const big = `fresh-${'v'.repeat(TOOL_OUTPUT_LIMIT + 1_000)}`;
    const outputs: string[] = [];
    await runToolLoop({
      handlers: [], ctx, maxSteps: 4, resume: { turns: [earlier], repeatable: () => true },
      remote: { tools: [{ name: 'search_web', description: 'Search.', parameters: { type: 'object', properties: {} } }] as never,
        dispatch: async () => ({ ok: true, data: { rows: big } }) as never },
      step: async (_tools, turns) => {
        if (turns.length === 1) return { text: '', tool_calls: [{ call_id: 'c1', name: 'search_web', arguments: '{"q":1}' }] };
        if (turns.length === 2) return { text: '', tool_calls: [{ call_id: 'c2', name: 'read_tool_output', arguments: JSON.stringify({ id: 'run-to-1', offset: 0, length: 4_000 }) }] };
        outputs.push(turns.at(-1)!.output);
        return { text: 'done' };
      },
    });
    expect(outputs[0]).toContain('not_found');
    expect(outputs[0]).not.toContain('fresh-');
  });
  it('threads stored output through the tool loop when offload is on', async () => {
    const store = inMemoryToolOutputStore();
    const big = { rows: 'z'.repeat(TOOL_OUTPUT_LIMIT + 2_000) };
    let seenOutput = '';
    const text = await runToolLoop({
      handlers: [readToolOutputHandler(store), {
        name: 'get_master_metrics',
        description: 'Big metrics dump.',
        schema: getContextArgsSchema,
        trigger_allowlist: triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('get_master_metrics')),
        autonomy_gated: false,
        handle: async () => ({ ok: true as const, data: big, source_taint: null }),
      }] as never,
      ctx, maxSteps: 3, offload: store,
      step: async (_tools, turns) => {
        if (turns.length === 0) return { text: '', tool_calls: [{ call_id: 'c1', name: 'get_master_metrics', arguments: '{}' }] };
        seenOutput = turns[0]!.output;
        return { text: 'done' };
      },
    });
    expect(text).toBe('done');
    expect(seenOutput).toContain('stored_output');
    expect(seenOutput).toContain('to-1');
    expect(seenOutput.length).toBeLessThan(TOOL_OUTPUT_LIMIT + 500);
  });
  it('clears every retained payload and metadata without reusing ids or retaining aggregate budget', async () => {
    const store = inMemoryToolOutputStore();
    const retired = [];
    for (let index = 0; index < 7; index++) retired.push(store.put('x'.repeat(MAX_STORED_ITEM_CHARS + 1), { call_id: `old-${index}` }));
    store.clear();
    for (const row of retired) { expect(store.stat(row.id)).toBeNull(); expect((await store.read(row.id, 0, 1))).toBeNull(); }
    const fresh = store.put('y'.repeat(MAX_STORED_ITEM_CHARS), { call_id: 'fresh' });
    store.put('z'.repeat(MAX_STORED_ITEM_CHARS));
    expect(fresh.id).toBe('to-8');
    expect(store.stat(fresh.id)).toMatchObject({ call_id: 'fresh', original_chars: MAX_STORED_ITEM_CHARS, stored_chars: MAX_STORED_ITEM_CHARS });
    expect((await store.read(fresh.id, 0, 1))?.text).toBe('y');
  });

});
