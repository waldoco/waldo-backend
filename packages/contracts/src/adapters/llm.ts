import { toolNameSchema } from '../tools/permissions';
import { z } from 'zod';
import type { AdapterResult } from '../core/error';
import { modelNameSchema, PROVIDER_OF, reasoningEffortSchema } from '../model/roster';


export const llmAttachmentSchema = z.strictObject({
  kind: z.enum(['image', 'file']),
  mime_type: z.string().min(1).max(128),
  filename: z.string().min(1).max(256),
  data_base64: z.string().min(1),
});
export type LLMAttachment = z.infer<typeof llmAttachmentSchema>;
// The providers' own per-request limits, from their documentation (checked 30 Nov 2026), never a count of Waldo's:
// - Anthropic Messages: 100 images a request for models with a 200k-token window (600 for others); requests up to 128 MB;
//   PDFs up to 100 pages a request under a 1M window (platform.claude.com/docs/en/build-with-claude/vision, .../pdf-support,
//   .../api/overview).
// - OpenAI: up to 1,500 images and 512 MB a request; files under 50 MB combined (developers.openai.com/api/docs/guides/
//   images-vision, .../pdf-files).
// A request can go to either, so it carries what the stricter one takes. The bytes are bounded separately, by size.
export const LLM_PROVIDER_ATTACHMENT_LIMITS = {
  anthropic: { files: 100, request_bytes: 128 * 1024 * 1024 },
  openai: { files: 1_500, request_bytes: 512 * 1024 * 1024, file_input_bytes: 50 * 1024 * 1024 },
} as const;
export const LLM_ATTACHMENTS_MAX = Math.min(...Object.values(LLM_PROVIDER_ATTACHMENT_LIMITS).map(limit => limit.files));

export const llmToolSchema = z.strictObject({
  name: z.string().min(1).max(64),
  description: z.string().min(1).max(1024),
  parameters: z.record(z.string(), z.unknown()),
  // With the request's tool_search on, a deferred tool is loaded through the provider's tool search, grouped under its
  // namespace where the provider has namespaces. Without tool_search both are ignored and the tool loads up front.
  namespace: z.string().regex(/^[a-z][a-z_]{0,31}$/).optional(),
  defer_loading: z.boolean().optional(),
});
export type LLMTool = z.infer<typeof llmToolSchema>;

// zod writes a format's own regex beside it (a date-time is about 420 characters of leap-year pattern). The format already
// names the shape to the model, and every call is still validated against the zod schema before it runs, so the regex is
// left out of the definition: about a seventh of the definition tokens sent every round. A pattern without a format is kept.
const withoutFormatPatterns = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(withoutFormatPatterns);
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  const formatted = typeof record.format === 'string';
  return Object.fromEntries(Object.entries(record).flatMap(([key, value]) => key === 'pattern' && formatted ? [] : [[key, withoutFormatPatterns(value)]]));
};

export const toolParameters = (schema: z.ZodType): Record<string, unknown> => {
  const json = withoutFormatPatterns(z.toJSONSchema(schema, { io: 'input' })) as Record<string, unknown>;
  // zod v4 stamps its output with a non-configurable '~standard' marker so the result can
  // double as a schema; that marker carries function values, which are not JSON. Tool
  // definitions ride the wire to providers and pass through request sanitisation, both of
  // which require pure JSON. The '$schema' dialect URI is dropped too: every definition is
  // sent every round, and the URI costs tokens while telling the model nothing.
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(json)) {
    if (key !== '~standard' && key !== '$schema') clean[key] = value;
  }
  return clean;
};

export const llmToolCallSchema = z.strictObject({
  call_id: z.string().min(1).max(128),
  name: z.string().min(1).max(64),
  // Wire ceiling only (ego-audit S4): a legitimately long tool call - a long email body, a
  // big doc - must not die in schema validation before any policy sees it. 128 Ki chars is a
  // pragmatic ceiling, not a proven provider bound: it is far above any real tool call, and
  // per-destination size POLICY belongs to the scribe (contracts/memory/sanitise.ts).
  arguments: z.string().max(131_072),
});
export type LLMToolCall = z.infer<typeof llmToolCallSchema>;

export const llmToolTurnSchema = z.strictObject({
  call: llmToolCallSchema,
  output: z.string().max(32_768),
  // The dispatcher's stamp on this result: outside text reaches the model labelled and sanitised as external.
  source_taint: z.literal('external').optional(),
  // Raw provider output items (encrypted reasoning, function calls) from the round that
  // produced this call; replayed verbatim so the model continues its own reasoning.
  prior_items: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type LLMToolTurn = z.infer<typeof llmToolTurnSchema>;

// The tool calls an earlier assistant reply made before it was written, with their results as a later turn may read them, so
// the model keeps what its tools read and the ids it may act on again. Only call records: a round's provider items (its
// reasoning, its signed thinking) never cross turns.
export const llmHistoryRoundSchema = llmToolTurnSchema.omit({ prior_items: true });
export type LLMHistoryRound = z.infer<typeof llmHistoryRoundSchema>;

export const llmMessageSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1),
  // On an assistant message: the rounds that reply ran, rendered before its words.
  prior_rounds: z.array(llmHistoryRoundSchema).optional(),
});
export type LLMMessage = z.infer<typeof llmMessageSchema>;

// No credential field exists here by design: provider keys live in the gateway BYOK store,
// never in the contract or Worker env (ADR-0069 §5.2).
// Cap on declared tools per request. Must stay >= the largest TOOL_PERMISSIONS ACL
// (user_message grants the ratified surface minus execute_code), and stay below
// provider hard limits (OpenAI: 128). permissions.test.ts asserts
// the parity so a growing tool surface fails CI instead of every live turn.
// The closed registry bounds requests; its ACLs must remain representable as the surface grows.
export const LLM_TOOLS_MAX = Math.min(toolNameSchema.options.length, 128);
// Tool calls and results one request may replay; a longer turn sends its most recent rounds.
export const LLM_TOOL_TURNS_MAX = 64;
export const llmRequestSchema = z.strictObject({
  model: modelNameSchema,
  system: z.string().min(1).optional(),
  // Where the per-owner text starts in `system`, so a provider that caches by marked prefix (Anthropic) places its marker on
  // the head every owner shares without searching the text. An offset outside the text leaves the system prompt one block.
  system_owner_from: z.int().min(1).optional(),
  messages: z.array(llmMessageSchema).min(1),
  // Wire ceiling only (ego-audit S5): 128,000 matches the largest published output limit of
  // a roster provider. It is not a request default - surfaces pin their own (telegram chat
  // pins 4,096) and the provider adapter reports an oversize finish as 'incomplete'
  // truthfully. Per-model derivation lands with the roster window table when the roster grows.
  max_tokens: z.int().min(1).max(128_000),
  temperature: z.number().min(0).max(2),
  // Prompt-cache affinity hint (OpenAI prompt_cache_key): stable per owner, never content,
  // never a credential. Providers without keyed caching ignore it.
  cache_key: z.string().min(1).max(128).optional(),
  // A run Waldo starts, on providers that cache by marked prefix (Anthropic): its head and the owner's history are what the
  // next run reads, minutes to hours later, and are kept an hour; its own context and rounds are read only by its later
  // rounds and are kept five minutes. Others ignore it.
  cache_profile: z.literal('scheduled').optional(),
  // With a scheduled profile: no run is expected within the hour, so the owner's memory files and history are kept five minutes,
  // not an hour; the head every owner shares keeps its hour. Others ignore it.
  owner_cache_minutes: z.literal(true).optional(),
  // A pass whose work is its tool calls (keeping memory): a finished reply with no text and no call means it is done, and comes
  // back as `quiet_end`. Without it such a reply is a miss, as it is for anyone waiting on words.
  may_end_quietly: z.literal(true).optional(),
  // OpenAI reasoning effort for this call; without it the adapter sends the roster's effort for
  // the model (OPENAI_REASONING). Providers without a reasoning effort ignore it.
  reasoning_effort: reasoningEffortSchema.optional(),
  // Asks the provider to constrain output to this JSON schema where it can (OpenAI strict
  // structured outputs). Callers still validate the result; other providers ignore it.
  response_format: z.strictObject({ name: z.string().min(1).max(64), schema: z.record(z.string(), z.unknown()) }).optional(),
  // Owner-sent images and files for the final user message. Kept outside messages so text
  // sanitisation never rewrites binary data; providers without file input reject the request.
  attachments: z.array(llmAttachmentSchema).min(1).max(LLM_ATTACHMENTS_MAX).optional(),
  tools: z.array(llmToolSchema).min(1).max(LLM_TOOLS_MAX).optional(),
  // Offers the provider's tool search over the deferred tools, with one routing line per namespace, and sends schemas
  // strict where the provider allows it. Absent, the request carries every tool up front, exactly as before.
  tool_search: z.strictObject({ namespaces: z.record(z.string().regex(/^[a-z][a-z_]{0,31}$/), z.string().min(1).max(512)) }).optional(),
  tool_turns: z.array(llmToolTurnSchema).max(LLM_TOOL_TURNS_MAX).optional(),
  // Offers the provider's own hosted web search beside the function tools, with the owner's approximate location
  // (ISO country code, IANA time zone). Its results arrive inside the response, as external content. Providers without
  // hosted search ignore it.
  web_search: z.strictObject({ country: z.string().regex(/^[A-Z]{2}$/).optional(), timezone: z.string().min(1).max(64).optional() }).optional(),
});
export type LLMRequest = z.infer<typeof llmRequestSchema>;

// Metering fields are required on every success — the ADR-0051 spend cap and the ADR-0069
// dogfood metering read them per step; cache_read_input_tokens is the native-cache
// verification signal (ADR-0069 §5.6). The refine encodes the corrected caching reality
// (ADR-0004 as amended; ADR-0069 §5): the gateway cache is exact-match only and never
// cross-provider, Workers AI serves no prompt caching at all, and only Anthropic-native
// cache_control pass-through produces cache reads.
export const llmResponseSchema = z
  .strictObject({
    model: modelNameSchema,
    text: z.string(),
    tool_calls: z.array(llmToolCallSchema).min(1).max(16).optional(),
    input_tokens: z.int().nonnegative(),
    output_tokens: z.int().nonnegative(),
    cache_read_input_tokens: z.int().nonnegative(),
    // Prompt tokens the provider wrote to its cache on this call, inside input_tokens and apart from the reads; they bill at
    // the provider's write rate. Absent when the provider wrote nothing or reports no count.
    cache_write_input_tokens: z.int().nonnegative().optional(),
    // Of those writes, the ones kept an hour (Anthropic's `ttl: '1h'`), which bill at a higher write rate. Absent when none.
    cache_write_1h_input_tokens: z.int().nonnegative().optional(),
    latency_ms: z.int().nonnegative(),
    output_items: z.array(z.record(z.string(), z.unknown())).optional(),
    truncated: z.boolean().optional(),
    // The model finished with nothing to say, on a request that allows it (`may_end_quietly`).
    quiet_end: z.literal(true).optional(),
    // A streamed call's time from sending the request to the model's first output, in ms.
    ttft_ms: z.int().nonnegative().optional(),
  })
  .refine((r) => r.text.length > 0 || r.tool_calls !== undefined || r.quiet_end === true, {
    error: 'a response carries text or tool calls, or says it ended quietly',
    path: ['text'],
  })
  .refine((r) => PROVIDER_OF[r.model] !== 'workers_ai' || r.cache_read_input_tokens === 0, {
    error: 'workers_ai has no prompt caching: cache_read_input_tokens must be 0',
    path: ['cache_read_input_tokens'],
  });
export type LLMResponse = z.infer<typeof llmResponseSchema>;

// ADR-0069 §5.3: the platform default collects prompt/response payloads at the gateway.
// This header rides every request as a non-configurable constant; the literal makes any
// other value unrepresentable. Gateway logs carry metadata only, never payload text.
export const gatewayConstantHeadersSchema = z.strictObject({
  'cf-aig-collect-log-payload': z.literal('false'),
});
export type GatewayConstantHeaders = z.infer<typeof gatewayConstantHeadersSchema>;

export const GATEWAY_CONSTANT_HEADERS: GatewayConstantHeaders = {
  'cf-aig-collect-log-payload': 'false',
};

// The LLMProvider seam (ADR-0004): every model — and every in-memory fake — is an adapter
// at this seam in front of CF AI Gateway. complete() never throws on a model failure; the
// coded AdapterResult drives the ADR-0069 §4 fallback ladder, and a fallback hop re-renders
// the prompt for the target model rather than replaying the previous hop's rendered string.
export interface LLMProvider {
  complete(request: LLMRequest): Promise<AdapterResult<LLMResponse>>;
  // The ADR-0039 classifier route: always the auxiliary roster role, never escalates.
  classify(content: string, taxonomy: string[]): Promise<string[]>;
}
