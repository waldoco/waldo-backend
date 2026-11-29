import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ownerLimitsOn } from '../src/channels/owner-do';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { DeliveryGateStore } from '../src/delivery-gate/store';
import { healthCardBudget } from '../src/health/trigger';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { ownerTyped } from './helpers/owner-typed';

// Under ONE_LOOP the old volume rules stand down: no count, cap or cooldown holds what Waldo says, and no code picks memory
// by the message. Each case is checked with the switch off as well, so the test fails if the gate is lost.
const inObject = <T>(name: string, work: (state: DurableObjectState) => Promise<T> | T) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state); });

describe('ONE_LOOP stands down the old volume rules', () => {
  it('a health card meets no cooldown or daily cap', async () => {
    await inObject(`stand-down-budget-${crypto.randomUUID()}`, state => {
      let now = Date.parse('2026-11-30T03:30:00Z');
      const store = new DeliveryGateStore(state.storage.sql);
      const capped = healthCardBudget(store, 'owner-1', 'Asia/Kolkata', () => now);
      const free = healthCardBudget(store, 'owner-1', 'Asia/Kolkata', () => now, true);
      capped.charge('health:2026-11-30');
      now += 10 * 60_000;
      expect(capped.admit('health:2026-11-30').verdict).toBe('wait');
      expect(free.admit('health:2026-11-30')).toEqual({ verdict: 'send' });
    });
  });
  it('the interrupt book is off with the switch', () => {
    expect(ownerLimitsOn({ PROACTIVE_GATE: '1' })).toBe(true);
    expect(ownerLimitsOn({ PROACTIVE_GATE: '1', ONE_LOOP: '1' })).toBe(false);
  });
  it('an owner turn carries no memory recalled for the message', async () => {
    const recalledIn = async (oneLoop: boolean) => inObject(`stand-down-recall-${crypto.randomUUID()}`, async state => {
      const memory = claimStore(state.storage.sql);
      memory.add({ kind: 'fact', text: 'Priya prefers meetings before eleven', source: 'stated', evidence: 'owner said so' }, '2026-11-29T10:00:00Z');
      const prompts: string[] = [];
      const gateway: LLMGatewayAdapter = { async complete(request) {
        if (!request.request.response_format) prompts.push(JSON.stringify(request.request));
        return { ok: true as const, data: { model: request.request.model, text: request.request.response_format ? '{}' : 'Before eleven suits her.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
      } };
      const responder = createOwnerResponder('fixture', undefined, memory, undefined, undefined, [] as never, undefined, false, undefined, undefined, gateway,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, oneLoop ? { oneLoop: true } : undefined);
      await responder.respond(ownerTyped({ traceId: `owner-${crypto.randomUUID()}`, conversationRef: 'owner', surface: 'whatsapp', text: 'When does Priya like to meet?', messageRef: { id: `wamid.${crypto.randomUUID()}`, conversationRef: 'owner' } }), async (_hop, work) => work());
      return prompts[0]!.includes('memory recalled for this message');
    });
    expect(await recalledIn(false)).toBe(true);
    expect(await recalledIn(true)).toBe(false);
  });
});
