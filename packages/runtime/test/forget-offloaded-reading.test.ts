import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { triggerTypeSchema, TOOL_PERMISSIONS, type LLMResponse, type LLMToolCall, type ToolName } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { memoryHandlers } from '../src/tools/live/memory';
import { ownerTyped } from './helpers/owner-typed';

// A stored copy keeps a health reading whole (owner ruling, 1 December 2026), so a forget must reach it: once the owner forgets
// the reading, reading the stored copy back returns nothing of it. Synthetic values only.
const allowlist = (name: ToolName) => triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes(name));
const call = (n: number, name: string, args: object): LLMToolCall => ({ call_id: `m${n}`, name, arguments: JSON.stringify(args) });
const READING = 'resting HR 52 bpm at the Lotus Hall gym';

it.each([
  ['without a forget, reading the copy back returns its text', false],
  ['a forget reaches a health reading in an offloaded copy: reading it back returns nothing of it', true],
] as const)('%s', async (_name, forget) => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`forget-offloaded-reading-${forget}`)), async (_instance, state) => {
    const memory = claimStore(state.storage.sql, (work) => state.storage.transactionSync(work));
    memory.add({ kind: 'fact', text: `Owner logged ${READING}`, source: 'stated', evidence: `"${READING}"`, origin: 'owner', source_ref: 'owner, fixture-1' }, '2026-12-01T01:00:00.000Z');
    const page = `${'Gym notes and schedule. '.repeat(1_500)}Latest check-in: ${READING}.`;
    const handlers = [
      { name: 'list_reminders' as const, description: 'The owner reminders.', schema: z.strictObject({}), trigger_allowlist: allowlist('list_reminders'), autonomy_gated: false,
        handle: async () => ({ ok: true as const, data: { page }, source_taint: null }) },
      ...memoryHandlers({ sql: state.storage.sql, store: memory, conversationRef: 'forget-offloaded-reading', hideHistory: async () => undefined }).filter((handler) => handler.name === 'forget_memory'),
    ];
    let stored: string | undefined;
    const outputs: string[] = [];
    let round = 0;
    const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
      if (!request.tools?.length) return { ok: true, data: { model: request.model, text: 'ok', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 } };
      for (const turn of request.tool_turns ?? []) outputs[Number(turn.call.call_id.slice(1))] = turn.output;
      stored ??= /"stored_output":"([^"]+)"/.exec(outputs[1] ?? '')?.[1];
      round += 1;
      const script: Record<number, LLMToolCall[]> = {
        1: [call(1, 'list_reminders', {})],
        2: [forget ? call(2, 'forget_memory', { topic: READING, scope_note: 'the gym reading' }) : call(2, 'list_reminders', {})],
        3: [call(3, 'read_tool_output', { id: stored ?? 'missing', offset: page.length - 2_000, length: 16_000 })],
      };
      const toolCalls = script[round];
      const data: LLMResponse = toolCalls
        ? { model: request.model, text: '', tool_calls: toolCalls, output_items: toolCalls.map((item) => ({ type: 'function_call', id: `fc_${item.call_id}`, ...item })), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 }
        : { model: request.model, text: 'Done.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 };
      return { ok: true, data };
    } };
    const args: Parameters<typeof createOwnerResponder> = ['fixture'];
    args[2] = memory; args[4] = { timezone: 'UTC', now: () => new Date(Date.UTC(2026, 11, 1, 1, 0, 0)) }; args[5] = handlers as never; args[7] = true; args[10] = gateway;
    await createOwnerResponder(...args).respond(ownerTyped({ traceId: 'forget-offloaded-reading-1', conversationRef: 'forget-offloaded-reading', surface: 'telegram', text: `Look up my reminders, then forget the ${READING}.` }), async (_hop, work) => work());
    expect(stored, 'the page was offloaded').toBeDefined();
    if (forget) expect(outputs[2], outputs[2]).toContain('"ok":true');
    expect(outputs[3]).toBeDefined();
    if (!forget) { expect(outputs[3]).toContain('Latest check-in: resting'); expect(outputs[3]).toContain('at the Lotus Hall gym'); return; }
    expect(outputs[3]).not.toContain('52 bpm');
    expect(outputs[3]).not.toContain('Latest check-in');
    expect(outputs[3]).not.toContain('invalid_args');
  });
});
