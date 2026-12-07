import { describe, expect, it } from 'vitest';
import type { LLMGatewayAdapter, LLMGatewayRequest } from '../src/llm/provider';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import { inventoryText, runContextText, type InventoryLine } from '../src/prompt/run-context';
import { ownerTyped } from './helpers/owner-typed';

const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();
const PHONE: readonly InventoryLine[] = [
  { what: "the phone's place, time zone and weather, where the owner shares them", count: null, read_with: 'get_device_context or get_weather' },
  { what: 'screen time, where the owner shares it', count: null, read_with: 'get_screen_time' },
  { what: 'reminders and routines', count: 3, read_with: 'list_reminders' },
];

const responder = (inventory?: () => Promise<readonly InventoryLine[]>) => {
  const requests: LLMGatewayRequest['request'][] = [];
  const logs: TurnLogEntry[] = [];
  const gateway: LLMGatewayAdapter = { async complete(request) {
    requests.push(request.request);
    return { ok: true as const, data: { model: request.request.model, text: request.request.response_format ? '{}' : 'Noted.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const owner = createOwnerResponder({ openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic', primary: 'anthropic', toolLoader: 'harness' }, undefined, undefined, (entry) => logs.push(entry), undefined, [], undefined, false, undefined, undefined, gateway,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, inventory ? { inventory } : {});
  return { owner, requests, logs };
};
const chat = (requests: readonly LLMGatewayRequest['request'][]) => requests.filter((request) => !request.response_format);
const lastMessage = (request: LLMGatewayRequest['request']) => JSON.stringify(request.messages.at(-1));

describe('inventoryText', () => {
  it('is the "What exists" section a Waldo-started run already carries, one renderer for both', () => {
    const text = inventoryText(PHONE);
    expect(text).toBe([
      'What exists:',
      "- the phone's place, time zone and weather, where the owner shares them: get_device_context or get_weather",
      '- screen time, where the owner shares it: get_screen_time',
      '- reminders and routines (3): list_reminders',
    ].join('\n'));
    const run = runContextText({ now: 0, zone: 'UTC', localNow: '1970-01-01T00:00', why: 'test', goals: '', notes: '', lifeSummary: '', told: [], facts: [], nextCursor: null, timers: [], standingFacts: [], inventory: PHONE });
    expect(run).toContain(text);
    expect(inventoryText([])).toBe('');
  });
});

describe('the owner\'s own message carries what exists and the tool that reads it', () => {
  it('puts the inventory on the owner\'s message, read once for the turn', async () => {
    let reads = 0;
    const { owner, requests } = responder(async () => { reads += 1; return PHONE; });
    await owner.respond(ownerTyped({ traceId: 'inv-1', conversationRef: 'owner', surface: 'app', text: 'where was I this afternoon?' }), timer);
    const told = lastMessage(chat(requests).at(-1)!);
    expect(told).toContain('What exists:');
    expect(told).toContain('get_screen_time');
    expect(told).toContain('reminders and routines (3): list_reminders');
    expect(reads).toBe(1);
  });

  it('keeps the cached prefix byte-identical: the system text and tools do not move with the inventory', async () => {
    const shapes = [];
    for (const inventory of [undefined, async () => PHONE, async () => PHONE.slice(0, 1)]) {
      const { owner, requests } = responder(inventory);
      await owner.respond(ownerTyped({ traceId: 'inv-2', conversationRef: 'owner', surface: 'app', text: 'hi' }), timer);
      const request = chat(requests).at(-1)!;
      shapes.push({ system: JSON.stringify(request.system ?? null), tools: JSON.stringify(request.tools ?? null), history: JSON.stringify(request.messages.slice(0, -1)), last: lastMessage(request) });
    }
    expect(new Set(shapes.map(shape => shape.system)).size).toBe(1);
    expect(new Set(shapes.map(shape => shape.tools)).size).toBe(1);
    expect(new Set(shapes.map(shape => shape.history)).size).toBe(1);
    expect(new Set(shapes.map(shape => shape.last)).size).toBe(3);
    expect(shapes[0]!.system).not.toContain('What exists');
  });

  it('a run Waldo started does not read it (its own run context lists what exists), and a slow read leaves the turn to go on', async () => {
    let asked = 0;
    const slow = responder(() => { asked += 1; return new Promise(() => undefined); });
    await slow.owner.respond(ownerTyped({ traceId: 'inv-3', conversationRef: 'owner', surface: 'app', text: 'hi' }), timer);
    expect(asked).toBe(1);
    expect(lastMessage(chat(slow.requests).at(-1)!)).not.toContain('What exists:');
    expect(slow.logs.some((entry) => entry.hop === 'inventory' && !entry.ok)).toBe(true);
    await slow.owner.prompt('job-1', 'owner', 'Check the loops.', timer, 'app', ['read_memory']);
    expect(asked).toBe(1);
  }, 15_000);
});
