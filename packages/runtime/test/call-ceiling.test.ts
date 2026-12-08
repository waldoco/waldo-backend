// Every model call is checked against its model's usable window before it is sent. Over it, the oldest history gives way
// first, with a note that says how much and which tool reads it; the owner's newest message is never cut. When even that does
// not fit, the call fails as oversize without reaching the provider, so its caller can send less.
import { describe, expect, it, vi } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, buildSessionState, MODEL_CONTEXT_SPECS, WORKERS_AI_GEMMA_4_26B_MODEL, type LLMRequest, type ModelName } from '@waldo/contracts';
import { callCeilingTokens, ceilingRefused, requestTokens, withCallCeiling } from '../src/llm/call-ceiling';
import { ownerModelGateway, ownerRoutePolicy } from '../src/llm/owner-routes';
import { RuntimeLLMProvider, type LLMGatewayAdapter, type LLMGatewayRequest } from '../src/llm/provider';
import { sanitise } from '../src/scribe/sanitiser';

const text = (tokens: number) => 'x'.repeat(Math.floor(tokens * 2.8));
const request = (model: ModelName, messages: LLMRequest['messages'], extra: Partial<LLMRequest> = {}): LLMGatewayRequest => ({
  request: { model, system: 'You are Waldo.', messages, max_tokens: 4_096, temperature: 0.2, ...extra },
  route: {} as never, step: { provider: 'anthropic', model } as never, context: 'full' as never, fallback_step: null as never, headers: {} as never,
});
const recording = () => {
  const seen: LLMGatewayRequest[] = [];
  const inner: LLMGatewayAdapter = { complete: async (input) => { seen.push(input); return { ok: true, data: { model: input.request.model, text: 'ok', input_tokens: 1, output_tokens: 1 } } as never; } };
  return { seen, gateway: withCallCeiling(inner) };
};

describe('callCeilingTokens', () => {
  it('is the model window less the output the call asks room for and the spec margin', () => {
    const spec = MODEL_CONTEXT_SPECS[WORKERS_AI_GEMMA_4_26B_MODEL];
    expect(callCeilingTokens(request(WORKERS_AI_GEMMA_4_26B_MODEL, [{ role: 'user', content: 'hi' }]).request))
      .toBe(spec.context_window_tokens - 4_096 - spec.safety_margin_tokens);
    expect(callCeilingTokens(request(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, [{ role: 'user', content: 'hi' }]).request)).toBeGreaterThan(800_000);
  });

  it('counts everything sent but owner attachments, which each provider bounds by its own rules', () => {
    const plain = request(WORKERS_AI_GEMMA_4_26B_MODEL, [{ role: 'user', content: 'hi' }]).request;
    const attached = { ...plain, attachments: [{ kind: 'image' as const, mime_type: 'image/png', filename: 'a.png', data_base64: 'A'.repeat(500_000) }] };
    expect(requestTokens(attached)).toBe(requestTokens(plain));
  });
});

describe('withCallCeiling', () => {
  it('sends a call under its ceiling exactly as built', async () => {
    const { seen, gateway } = recording();
    const sent = request(WORKERS_AI_GEMMA_4_26B_MODEL, [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'now' }]);
    await gateway.complete(sent);
    expect(seen).toEqual([sent]);
  });

  it('over the ceiling, drops the oldest history, names what it left out, and keeps the newest message whole', async () => {
    const { seen, gateway } = recording();
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const history = Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, content: `turn ${index} ${text(12_000)}` }));
    const newest = { role: 'user' as const, content: `the question ${text(4_000)}` };
    const sent = request(WORKERS_AI_GEMMA_4_26B_MODEL, [...history, newest]);
    expect(requestTokens(sent.request)).toBeGreaterThan(callCeilingTokens(sent.request));
    const result = await gateway.complete(sent);
    const line = JSON.parse(String(logs.mock.calls.find(([raw]) => String(raw).includes('call_ceiling'))![0]));
    logs.mockRestore();
    expect(result.ok).toBe(true);
    const fitted = seen[0]!.request;
    expect(requestTokens(fitted)).toBeLessThanOrEqual(callCeilingTokens(fitted));
    expect(fitted.messages.at(-1)).toEqual(newest);
    expect(fitted.messages[0]!.role).toBe('user');
    const dropped = sent.request.messages.length - fitted.messages.length;
    expect(dropped).toBeGreaterThan(0);
    expect(fitted.messages[0]!.content).toMatch(new RegExp(`^\\[${dropped} earlier messages .*search_episodes`));
    // The kept history is the newest, in order, with nothing cut inside a message.
    expect(fitted.messages.slice(1)).toEqual(sent.request.messages.slice(dropped + 1));
    expect(fitted.messages[0]!.content.endsWith(sent.request.messages[dropped]!.content)).toBe(true);
    expect(fitted.system).toBe(sent.request.system);
    // The log carries counts only, never text.
    expect(line).toMatchObject({ hop: 'call_ceiling', ok: true, model: WORKERS_AI_GEMMA_4_26B_MODEL, dropped_messages: dropped });
    expect(JSON.stringify(line)).not.toContain('turn 0');
  });

  it('fails as oversize, without reaching the provider, when even the newest message alone does not fit', async () => {
    const { seen, gateway } = recording();
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sent = request(WORKERS_AI_GEMMA_4_26B_MODEL, [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: text(130_000) }]);
    const result = await gateway.complete(sent);
    logs.mockRestore();
    expect(seen).toHaveLength(0);
    expect(result).toMatchObject({ ok: false, code: 'oversize', retry: { allowed: false } });
  });

  it('holds each attempt to its own model: the same call fits a large window untouched', async () => {
    const { seen, gateway } = recording();
    const history = Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, content: `turn ${index} ${text(12_000)}` }));
    const sent = request(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, [...history, { role: 'user', content: 'now' }]);
    await gateway.complete(sent);
    expect(seen).toEqual([sent]);
  });
});

describe('the owner path', () => {
  it('holds every owner-path call to the ceiling before any provider is reached', async () => {
    const net = vi.spyOn(globalThis, 'fetch');
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const sent = request(WORKERS_AI_GEMMA_4_26B_MODEL, [{ role: 'user', content: text(130_000) }]);
      const result = await ownerModelGateway({ openaiApiKey: 'fictional-model-key', anthropicApiKey: 'fictional-model-key' }).complete(sent);
      expect(result).toMatchObject({ ok: false, code: 'oversize' });
      expect(net).not.toHaveBeenCalled();
    } finally { net.mockRestore(); logs.mockRestore(); }
  });
});

describe('a refusal its caller can act on', () => {
  const canaries = ['1111111111111111', '2222222222222222', '3333333333333333'];
  const ctx = { authenticatedUserId: 'user-1', trigger: 'user_message' as const, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null, sanitise,
    session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: 1_700_000_000_000 }) };
  const ask = (gateway: LLMGatewayAdapter, content: string) => new RuntimeLLMProvider({ gateway }).complete({
    trigger: 'user_message', policy: ownerRoutePolicy(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, { openaiApiKey: 'fixture-openai', anthropicApiKey: 'fixture-anthropic' }),
    renderRequest: () => ({ system: 'You are Waldo.', messages: [{ role: 'user' as const, content }], max_tokens: 64, temperature: 0.2 }),
    renderTemplate: () => 'I could not answer that just now.',
  }, ctx);

  it('a call past every model\'s ceiling comes back as the ceiling\'s refusal, not the floor line; an output cut short gets the floor', async () => {
    const quiet = [vi.spyOn(console, 'log').mockImplementation(() => undefined), vi.spyOn(console, 'warn').mockImplementation(() => undefined)];
    try {
      const refused = await ask(recording().gateway, text(1_100_000));
      expect(refused.ok).toBe(false);
      expect(ceilingRefused(refused as never)).toBe(true);
      const cut = await ask({ complete: async () => ({ ok: false, code: 'oversize', error: 'Anthropic output incomplete: max_tokens', retry: { allowed: false } }) as never }, 'hello');
      expect(cut).toMatchObject({ ok: true, response: { text: 'I could not answer that just now.' } });
    } finally { quiet.forEach(spy => spy.mockRestore()); }
  });
});
