// Owning ADRs: ADR-0069 (roster, metering, fallback semantics), ADR-0004 (gateway seam;
// exact-match-only caching per its amendment).
// Invariants under test: request/response shapes with required metering fields; zero prompt
// caching on workers_ai; payload logging pinned off; AdapterResult carries success under the
// data key (legacy response key rejected); the seam is satisfiable by a pure in-memory fake
// that resolves a coded failure instead of throwing.
// Failure modes caught: metering-field drift breaking the ADR-0051 spend-cap reads, a
// cache-read claim on a cacheless provider, payload logging silently re-enabled, a provider
// key smuggled into the contract, a throwing adapter stalling the fallback ladder, and a
// fallback hop replaying the previous hop's rendered prompt.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AdapterResult } from '../core/error';
import type { ModelName } from '../model/roster';
import { modelNameSchema, ROSTER } from '../model/roster';
import type { LLMProvider, LLMRequest, LLMResponse } from './llm';
import {
  GATEWAY_CONSTANT_HEADERS,
  toolParameters,
  gatewayConstantHeadersSchema,
  llmMessageSchema,
  llmRequestSchema,
  llmResponseSchema,
} from './llm';

const baseRequest: LLMRequest = {
  model: ROSTER.primary,
  messages: [{ role: 'user', content: 'compose the morning brief' }],
  max_tokens: 1_024,
  temperature: 0.7,
};

const baseResponse: LLMResponse = {
  model: ROSTER.primary,
  text: 'brief composed',
  input_tokens: 812,
  output_tokens: 120,
  cache_read_input_tokens: 0,
  latency_ms: 950,
};

class ScriptedProvider implements LLMProvider {
  readonly seen: LLMRequest[] = [];

  constructor(private readonly script: (request: LLMRequest) => AdapterResult<LLMResponse>) {}

  async complete(request: LLMRequest): Promise<AdapterResult<LLMResponse>> {
    this.seen.push(request);
    return this.script(request);
  }

  async classify(content: string, taxonomy: string[]): Promise<string[]> {
    return taxonomy.filter((label) => content.includes(label));
  }
}

describe('llmMessage', () => {
  it('role is exactly user and assistant, in order', () => {
    expect(llmMessageSchema.shape.role.options).toEqual(['user', 'assistant']);
  });

  it('rejects a message role outside user|assistant', () => {
    expect(llmMessageSchema.safeParse({ role: 'system', content: 'x' }).success).toBe(false);
  });

  it('rejects empty message content', () => {
    expect(llmMessageSchema.safeParse({ role: 'user', content: '' }).success).toBe(false);
  });
});

describe('llmRequest', () => {
  it('accepts a request for every roster model, with and without a system prompt', () => {
    for (const model of modelNameSchema.options) {
      expect(llmRequestSchema.safeParse({ ...baseRequest, model }).success).toBe(true);
    }
    expect(llmRequestSchema.safeParse({ ...baseRequest, system: 'soul prefix' }).success).toBe(
      true,
    );
  });

  it('rejects a model id outside the roster (the phantom-pin failure class)', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, model: 'not-in-roster' }).success).toBe(
      false,
    );
  });

  it('rejects max_tokens outside 1..128000 (wire ceiling, S5)', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, max_tokens: 0 }).success).toBe(false);
    expect(llmRequestSchema.safeParse({ ...baseRequest, max_tokens: 8_192 }).success).toBe(true);
    expect(llmRequestSchema.safeParse({ ...baseRequest, max_tokens: 32_768 }).success).toBe(true);
    expect(llmRequestSchema.safeParse({ ...baseRequest, max_tokens: 128_001 }).success).toBe(false);
  });

  it('rejects temperature outside 0..2', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, temperature: -0.1 }).success).toBe(false);
    expect(llmRequestSchema.safeParse({ ...baseRequest, temperature: 2.1 }).success).toBe(false);
  });

  it('rejects an empty messages array', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, messages: [] }).success).toBe(false);
  });

  it('rejects an api_key field — provider keys live in gateway BYOK, never in the contract', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, api_key: 'sk-anything' }).success).toBe(
      false,
    );
  });

  it('carries an optional reasoning effort of low or medium, never none or minimal', () => {
    expect(llmRequestSchema.safeParse(baseRequest).success).toBe(true);
    for (const effort of ['low', 'medium']) {
      expect(llmRequestSchema.safeParse({ ...baseRequest, reasoning_effort: effort }).success, effort).toBe(true);
    }
    for (const effort of ['none', 'minimal', 'max', '']) {
      expect(llmRequestSchema.safeParse({ ...baseRequest, reasoning_effort: effort }).success, effort).toBe(false);
    }
  });

  it('carries an optional offset where the per-owner system text starts, a positive integer', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, system: 'shared head\n\nowner text', system_owner_from: 11 }).success).toBe(true);
    for (const system_owner_from of [0, -1, 1.5, '11', null]) {
      expect(llmRequestSchema.safeParse({ ...baseRequest, system: 'shared head\n\nowner text', system_owner_from }).success, String(system_owner_from)).toBe(false);
    }
  });

  it('carries an optional hosted web search with an approximate location', () => {
    for (const web_search of [{}, { country: 'IN' }, { timezone: 'Asia/Kolkata' }, { country: 'IN', timezone: 'Asia/Kolkata' }]) {
      expect(llmRequestSchema.safeParse({ ...baseRequest, web_search }).success, JSON.stringify(web_search)).toBe(true);
    }
    for (const web_search of [{ country: 'India' }, { country: 'in' }, { timezone: '' }, { city: 'Bengaluru' }, null]) {
      expect(llmRequestSchema.safeParse({ ...baseRequest, web_search }).success, JSON.stringify(web_search)).toBe(false);
    }
  });
});

describe('llmResponse metering', () => {
  it('a response with no text and no call is refused unless it says it ended quietly', () => {
    const { tool_calls: _calls, ...bare } = { ...baseResponse, text: '' } as Record<string, unknown>;
    expect(llmResponseSchema.safeParse(bare).success).toBe(false);
    expect(llmResponseSchema.safeParse({ ...bare, quiet_end: true }).success).toBe(true);
    expect(llmResponseSchema.safeParse({ ...bare, quiet_end: false }).success).toBe(false);
  });

  it('metering key set is exactly the contract fields, in order', () => {
    expect(Object.keys(llmResponseSchema.shape)).toEqual([
      'model',
      'text',
      'tool_calls',
      'input_tokens',
      'output_tokens',
      'cache_read_input_tokens',
      'cache_write_input_tokens',
      'cache_write_1h_input_tokens',
      'latency_ms',
      'output_items',
      'truncated',
      'quiet_end',
      'ttft_ms',
    ]);
  });

  it('may carry cache writes as a whole, non-negative count, and needs none', () => {
    expect(llmResponseSchema.safeParse({ ...baseResponse, cache_write_input_tokens: 900 }).success).toBe(true);
    for (const cache_write_input_tokens of [-1, 1.5, '900', null]) expect(llmResponseSchema.safeParse({ ...baseResponse, cache_write_input_tokens }).success, String(cache_write_input_tokens)).toBe(false);
  });

  it('may carry the one-hour share of its cache writes as a whole, non-negative count, and needs none', () => {
    expect(llmResponseSchema.safeParse({ ...baseResponse, cache_write_input_tokens: 900, cache_write_1h_input_tokens: 800 }).success).toBe(true);
    for (const cache_write_1h_input_tokens of [-1, 1.5, '800', null]) expect(llmResponseSchema.safeParse({ ...baseResponse, cache_write_1h_input_tokens }).success, String(cache_write_1h_input_tokens)).toBe(false);
  });

  it('a streamed response may carry its time to first token as a whole, non-negative number of ms', () => {
    expect(llmResponseSchema.safeParse({ ...baseResponse, ttft_ms: 420 }).success).toBe(true);
    for (const ttft_ms of [-1, 1.5, '420', null]) expect(llmResponseSchema.safeParse({ ...baseResponse, ttft_ms }).success, String(ttft_ms)).toBe(false);
  });

  it('requests may declare tools and replay prior tool turns', () => {
    const call = { call_id: 'c1', name: 'get_context', arguments: '{}' };
    const tools = [{ name: 'get_context', description: 'Current time and timezone', parameters: { type: 'object', properties: {} } }];
    expect(llmRequestSchema.safeParse({ ...baseRequest, tools, tool_turns: [{ call, output: '{"ok":true}' }] }).success).toBe(true);
  });

  it('a replayed tool turn may carry the dispatcher\'s external stamp, and only that one', () => {
    const call = { call_id: 'c1', name: 'raise_approval', arguments: '{}' };
    expect(llmRequestSchema.safeParse({ ...baseRequest, tool_turns: [{ call, output: '{"ok":true}', source_taint: 'external' }] }).success).toBe(true);
    for (const source_taint of [null, 'internal', true]) expect(llmRequestSchema.safeParse({ ...baseRequest, tool_turns: [{ call, output: '{"ok":true}', source_taint }] }).success, String(source_taint)).toBe(false);
  });

  it('tool-call arguments use a wire ceiling, not a size policy (S4)', () => {
    // A legitimately long tool call (long email body, big doc) must clear the wire schema;
    // per-destination size policy is the scribe's job, not the wire's. The ceiling only
    // rejects absurdly large payloads.
    const legit = { call_id: 'c1', name: 'draft_email', arguments: JSON.stringify({ body: 'x'.repeat(100_000) }) };
    expect(llmRequestSchema.safeParse({ ...baseRequest, tool_turns: [{ call: legit, output: '{"ok":true}' }] }).success).toBe(true);
    const absurd = { call_id: 'c1', name: 'draft_email', arguments: 'x'.repeat(131_073) };
    expect(llmResponseSchema.safeParse({ ...baseResponse, text: '', tool_calls: [absurd] }).success).toBe(false);
  });

  it('carries text or tool calls, never neither', () => {
    const call = { call_id: 'c1', name: 'get_context', arguments: '{}' };
    expect(llmResponseSchema.safeParse({ ...baseResponse, text: '' }).success).toBe(false);
    expect(llmResponseSchema.safeParse({ ...baseResponse, text: '', tool_calls: [call] }).success).toBe(true);
  });

  it('accepts a fully metered success', () => {
    expect(llmResponseSchema.safeParse(baseResponse).success).toBe(true);
  });

  it('rejects a negative token count', () => {
    expect(llmResponseSchema.safeParse({ ...baseResponse, input_tokens: -1 }).success).toBe(false);
  });

  it('rejects a missing metering field', () => {
    const missingLatency: Record<string, unknown> = { ...baseResponse };
    delete missingLatency['latency_ms'];
    expect(llmResponseSchema.safeParse(missingLatency).success).toBe(false);
  });

  it('rejects empty response text', () => {
    expect(llmResponseSchema.safeParse({ ...baseResponse, text: '' }).success).toBe(false);
  });

  it('rejects an unknown response field (strictObject drift)', () => {
    expect(llmResponseSchema.safeParse({ ...baseResponse, confidence: 0.9 }).success).toBe(false);
  });

  // Canary detection is hook territory (ADR-0032); the contract must pass text through
  // unaltered so the upstream leak check stays sound.
  it('passes response text through unaltered, canary markers included', () => {
    const text = 'summary deadbeefdeadbeef end';
    expect(llmResponseSchema.parse({ ...baseResponse, text }).text).toBe(text);
  });
});

describe('caching contract — corrected, not stale', () => {
  it('accepts cache reads on an anthropic model (native cache pass-through signal)', () => {
    expect(
      llmResponseSchema.safeParse({
        ...baseResponse,
        model: ROSTER.reasoning,
        cache_read_input_tokens: 2_048,
      }).success,
    ).toBe(true);
  });

  it('rejects a cache-read claim on a workers_ai model — no prompt caching exists there', () => {
    expect(
      llmResponseSchema.safeParse({ ...baseResponse, cache_read_input_tokens: 64 }).success,
    ).toBe(false);
  });

  it('does NOT carry the stale semantic-cache or cross-provider-cache fields', () => {
    expect(llmRequestSchema.safeParse({ ...baseRequest, semantic_cache: true }).success).toBe(
      false,
    );
    expect(
      llmRequestSchema.safeParse({ ...baseRequest, cross_provider_cache: true }).success,
    ).toBe(false);
  });
});

describe('GATEWAY_CONSTANT_HEADERS', () => {
  it('pins payload logging off on every request', () => {
    expect(gatewayConstantHeadersSchema.safeParse(GATEWAY_CONSTANT_HEADERS).success).toBe(true);
    expect(GATEWAY_CONSTANT_HEADERS['cf-aig-collect-log-payload']).toBe('false');
  });

  it('rejects re-enabling payload logging', () => {
    expect(
      gatewayConstantHeadersSchema.safeParse({ 'cf-aig-collect-log-payload': 'true' }).success,
    ).toBe(false);
  });

  it('rejects an unknown header key', () => {
    expect(
      gatewayConstantHeadersSchema.safeParse({ ...GATEWAY_CONSTANT_HEADERS, 'x-extra': '1' })
        .success,
    ).toBe(false);
  });
});

describe('LLMProvider seam — fake providers', () => {
  it('carries success under the data key — the legacy response key does not typecheck', async () => {
    const provider = new ScriptedProvider(() => ({ ok: true, data: baseResponse }));
    const result = await provider.complete(baseRequest);
    expect(result.ok).toBe(true);
    expect('data' in result).toBe(true);
    expect('response' in result).toBe(false);
    // @ts-expect-error the legacy { ok: true, response } shape must not satisfy AdapterResult
    const legacy: AdapterResult<LLMResponse> = { ok: true, response: baseResponse };
    void legacy;
  });

  it('resolves a coded failure instead of throwing on model failure', async () => {
    const provider = new ScriptedProvider(() => ({
      ok: false,
      error: 'model unavailable',
      code: 'transient',
    }));
    await expect(provider.complete(baseRequest)).resolves.toEqual({
      ok: false,
      error: 'model unavailable',
      code: 'transient',
    });
  });

  it('a rate-limited failure walks the reasoning chain, re-rendering the prompt per hop', async () => {
    let calls = 0;
    const provider = new ScriptedProvider((request) => {
      calls += 1;
      return calls <= 2
        ? { ok: false, error: 'provider saturated', code: 'rate_limited' }
        : { ok: true, data: { ...baseResponse, model: request.model } };
    });

    // Reasoning-tier availability chain (ADR-0069 §4): reasoning → fallback → primary.
    // Each hop renders a provider-shaped prompt for its own target model.
    const renderFor = (model: ModelName): string => `shaped-for:${model}`;
    const chain = [ROSTER.reasoning, ROSTER.fallback, ROSTER.primary];
    let final: AdapterResult<LLMResponse> | undefined;
    for (const model of chain) {
      final = await provider.complete({ ...baseRequest, model, system: renderFor(model) });
      if (final.ok) break;
    }

    expect(final?.ok).toBe(true);
    expect(provider.seen.map((r) => r.model)).toEqual(chain);
    const rendered = provider.seen.map((r) => r.system);
    expect(new Set(rendered).size).toBe(chain.length);
  });

  it('classify is satisfiable by a pure fake returning labels drawn from the taxonomy', async () => {
    const provider = new ScriptedProvider(() => ({ ok: true, data: baseResponse }));
    const labels = await provider.classify('a constellation ask', ['constellation', 'pattern']);
    expect(labels).toEqual(['constellation']);
  });
});

describe('toolParameters', () => {
  it('returns pure JSON: no ~standard marker, no non-JSON values anywhere in the tree', () => {
    const params = toolParameters(
      z.object({ q: z.string().min(1).max(200), n: z.number().int().optional() }),
    );
    expect(params).not.toHaveProperty('~standard');
    // JSON round-trip equality catches functions, undefined, symbols, and class instances
    // nested anywhere - the values that broke request sanitisation and would ride the wire.
    expect(JSON.parse(JSON.stringify(params))).toEqual(params);
    expect(params.type).toBe('object');
  });

  // Every definition rides every round's tool list; a dialect URI tells the model nothing.
  it('omits the $schema dialect marker', () => {
    expect(toolParameters(z.strictObject({ q: z.string() }))).not.toHaveProperty('$schema');
  });

  // The format names the shape; the zod schema still validates every call before it runs.
  it('keeps a format but drops the regex zod writes beside it, at any depth, and keeps a pattern with no format', () => {
    const schema = z.strictObject({
      at: z.iso.datetime({ offset: true }),
      to: z.array(z.email()),
      range: z.strictObject({ from: z.iso.datetime({ offset: true }) }),
      code: z.string().regex(/^[a-z]{3}$/),
    });
    const params = JSON.stringify(toolParameters(schema));
    expect(params.match(/"format":"date-time"/g)).toHaveLength(2);
    expect(params).toContain('"format":"email"');
    expect(params.match(/"pattern"/g)).toHaveLength(1);
    expect(params).toContain('"pattern":"^[a-z]{3}$"');
    expect(schema.safeParse({ at: 'not a time', to: ['x@example.test'], range: { from: '2026-11-04T09:00:00Z' }, code: 'abc' }).success).toBe(false);
  });
});
