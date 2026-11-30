import { describe, expect, it } from 'vitest';
import {
  TURN_EVENT_SCHEMA_VERSION,
  costKindSchema,
  executionRungSchema,
  rungBlockedReasonSchema,
  turnEventSchema,
  turnModelUsageSchema,
  turnOutcomeSchema,
  turnDeliverySchema,
  turnTelemetryFreeOfText,
} from './turn-event';

const minimal = { trace: 'tg-1', hop: 'llm_reply', ms: 12, ok: true };

describe('turn event schema v17', () => {
  it('pins the schema version and the ladder, outcome and cost vocabularies', () => {
    expect(TURN_EVENT_SCHEMA_VERSION).toBe('17');
    expect(turnDeliverySchema.options).toEqual(['delivered', 'partly_delivered', 'failed', 'unknown']);
    expect(executionRungSchema.options).toEqual(['memory', 'connector', 'email', 'fetch', 'browser', 'sandbox', 'mac', 'human']);
    expect(rungBlockedReasonSchema.options).toEqual(['approval_required', 'policy_denied', 'budget_exhausted', 'unavailable', 'auth_required', 'timed_out', 'unsupported', 'on_hold', 'challenge', 'login_required', 'js_required', 'device_offline']);
    expect(turnOutcomeSchema.options).toEqual(['answered', 'completed', 'failed', 'dropped', 'delivery_pending', 'blocked']);
    expect(costKindSchema.options).toEqual(['turn', 'background', 'worker', 'heartbeat', 'eval']);
  });

  it('a tool hop can name device_offline as its blocked reason, and nothing outside the vocabulary', () => {
    expect(turnEventSchema.safeParse({ ...minimal, hop: 'tool', rung: 'mac', blocked_reason: 'device_offline' }).success).toBe(true);
    expect(turnEventSchema.safeParse({ ...minimal, hop: 'tool', rung: 'mac', blocked_reason: 'mac_offline' }).success).toBe(false);
  });

  it('accepts every v8 field unchanged', () => {
    const v8 = {
      ...minimal, owner: 'do-1', owner_id: '10000000-0000-0000-0000-00000000000a', owner_email: 'a@test.invalid', owner_identity: 'verified',
      principal: 'prn_x', error: 'boom', detail: 'd', code: 'transient:x', guard: 'g', cost_kind: 'turn', responsibility_id: 'r1',
      usage: { model: 'm', input: 10, output: 2, cached: 4, web_searches: 1 },
      shape: { system_bytes: 1, request_bytes: 2, context: { tools_count: 3, tools_bytes: 400, tool_turns_bytes: 0, history_messages: 1, history_bytes: 9, current_bytes: 3, attachments: 0, system_sections: { behavior: 1 } } },
      text: { input: 'hi', output: 'yo', reasoning: 'r' },
    };
    expect(turnEventSchema.parse(v8)).toEqual(v8);
  });

  it('accepts the v9 additions as optional, typed fields', () => {
    const v9 = {
      ...minimal,
      tools_called: 2, parallel_batches: 1, rung: 'connector', blocked_reason: 'approval_required', job_id: 'job_01HZX', job_profile: 'reader',
      browser_ms: 0, sandbox_ms: 0, error_code: 'rate_limited', provider: 'openai', fallback_fired: false, ttft_ms: 420, outcome: 'answered',
      usage: { model: 'm', input: 10, output: 2, cached: 4 },
      shape: { system_bytes: 1, request_bytes: 2, context: { tools_count: 3, tools_bytes: 400, tools_tokens_est: 100, tool_turns_bytes: 0, history_messages: 1, history_bytes: 9, current_bytes: 3, attachments: 0 } },
    };
    expect(turnEventSchema.parse(v9)).toEqual(v9);
    expect(turnEventSchema.parse(minimal)).toEqual(minimal);
  });

  it('accepts a tool search rejection made of identifiers and refuses prose', () => {
    const reason = 'OpenAI request failed (400 unsupported_parameter tools[12].type)';
    expect(turnEventSchema.parse({ ...minimal, tool_search_rejection: reason })).toEqual({ ...minimal, tool_search_rejection: reason });
    expect(turnEventSchema.safeParse({ ...minimal, tool_search_rejection: 'OpenAI request failed: "the owner wrote this"' }).success).toBe(false);
    // Words inside the brackets are prose too, however plain: only a status and up to two identifiers fit.
    expect(turnEventSchema.safeParse({ ...minimal, tool_search_rejection: 'OpenAI request failed (400 my dentist is on Elm Road)' }).success).toBe(false);
    expect(turnEventSchema.parse({ ...minimal, tool_search_rejection: 'gateway_http_400' }).tool_search_rejection).toBe('gateway_http_400');
    expect(turnEventSchema.parse({ ...minimal, tool_search_rejection: 'Anthropic request failed (400 invalid_request_error)' }).tool_search_rejection).toBeDefined();
  });
  it('sizes each cache layer as a count and says whether the history window moved, as a boolean only', () => {
    const context = { tools_count: 3, tools_bytes: 400, tool_turns_bytes: 0, history_messages: 4, history_bytes: 900, current_bytes: 30, attachments: 0,
      system_tokens_est: 5_000, history_tokens_est: 225, current_tokens_est: 8, history_moved: true, context_sections: { recall: 120, clock: 40 } };
    const shape = { system_bytes: 1, request_bytes: 2, context };
    expect(turnEventSchema.parse({ ...minimal, shape })).toEqual({ ...minimal, shape });
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, context: { ...context, history_moved: 'yes' } } }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, context: { ...context, history_tokens_est: -1 } } }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, context: { ...context, context_sections: { recalled_text: 3 } } } }).success).toBe(false);
  });
  it('names a call\'s ceiling as a count and whether the call went over it as a boolean only', () => {
    const context = { tools_count: 3, tools_bytes: 400, tool_turns_bytes: 0, history_messages: 4, history_bytes: 900, current_bytes: 30, attachments: 0, ceiling_tokens: 40_000, over_ceiling: false };
    const shape = { system_bytes: 1, request_bytes: 2, context };
    expect(turnEventSchema.parse({ ...minimal, shape })).toEqual({ ...minimal, shape });
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, context: { ...context, over_ceiling: 'no' } } }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, context: { ...context, ceiling_tokens: 'chat' } } }).success).toBe(false);
  });

  it('accepts tool_search_degraded as a boolean and nothing else', () => {
    expect(turnEventSchema.parse({ ...minimal, tool_search_degraded: true })).toEqual({ ...minimal, tool_search_degraded: true });
    expect(turnEventSchema.safeParse({ ...minimal, tool_search_degraded: 'yes' }).success).toBe(false);
  });

  it('carries the voice block version on a call as a count, never text', () => {
    const shape = { system_bytes: 1, request_bytes: 2, voice_version: 2 };
    expect(turnEventSchema.parse({ ...minimal, shape })).toEqual({ ...minimal, shape });
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, voice_version: 'v2' } }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, shape: { ...shape, voice_version: -1 } }).success).toBe(false);
  });

  it('rejects free text or unknown enum members in the v9 fields', () => {
    expect(turnEventSchema.safeParse({ ...minimal, rung: 'telepathy' }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, outcome: 'meh' }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, job_id: 'the owner said hello' }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, job_profile: 'Reader Profile (v2)' }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, error_code: 'OpenAI said: boom!' }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, tools_called: -1 }).success).toBe(false);
    expect(turnEventSchema.safeParse({ ...minimal, ttft_ms: Number.NaN }).success).toBe(false);
  });

  it('names the fields that may carry free text, so sinks know what to gate', () => {
    expect(turnTelemetryFreeOfText({ ...minimal, error: 'x', detail: 'y', text: { input: 'z' }, guard: 'g', owner_email: 'e' })).toEqual({ ...minimal });
    expect(turnTelemetryFreeOfText({ ...minimal, rung: 'mac', tools_called: 1 })).toEqual({ ...minimal, rung: 'mac', tools_called: 1 });
  });
});

describe('a model call\'s one-hour cache writes', () => {
  it('may be named as a whole, non-negative count, and need not be', () => {
    const usage = { model: 'm', input: 10, output: 1, cached: 0, cache_write: 9 };
    expect(turnModelUsageSchema.safeParse(usage).success).toBe(true);
    expect(turnModelUsageSchema.safeParse({ ...usage, cache_write_1h: 8 }).success).toBe(true);
    for (const cache_write_1h of [-1, 1.5, '8', null]) expect(turnModelUsageSchema.safeParse({ ...usage, cache_write_1h }).success, String(cache_write_1h)).toBe(false);
  });

  it('v17: an outbox and an ingress span carry closed lists, counts, timings and ids only', () => {
    const outbox = { ...minimal, hop: 'outbox', delivery: 'partly_delivered', parts: 3, parts_reached: 1, surface: 'whatsapp', arrival_reported: true, source_trace: 'run:abc' };
    const ingress = { ...minimal, hop: 'ingress', fact_kind: 'approved_call', duplicate: false, lag_ms: 1200, source_trace: 'wa-wamid.1' };
    expect(turnEventSchema.parse(outbox)).toEqual(outbox);
    expect(turnEventSchema.parse(ingress)).toEqual(ingress);
    for (const bad of [{ delivery: 'sent' }, { parts: -1 }, { surface: 'sms' }, { fact_kind: 'email' }, { duplicate: 'no' }, { lag_ms: -5 }, { source_trace: 'has space' }])
      expect(turnEventSchema.safeParse({ ...minimal, ...bad }).success).toBe(false);
    // None of them is text, so a sink with capture off keeps every one.
    expect(turnTelemetryFreeOfText(turnEventSchema.parse(outbox))).toEqual(outbox);
    expect(turnTelemetryFreeOfText(turnEventSchema.parse(ingress))).toEqual(ingress);
  });
});
