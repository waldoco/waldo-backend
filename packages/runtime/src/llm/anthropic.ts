import Anthropic from '@anthropic-ai/sdk';
import { validModelCredential } from './credential-shape';
import { ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_PROVIDER, MODEL_REASONING, PROVIDER_OF, type LLMAttachment, type LLMRequest, type LLMHistoryRound, type LLMToolCall, type LLMToolTurn, type ModelName } from '@waldo/contracts';
import { OUTPUT_ITEM_PROVIDER, outputItemProvider, type LLMGatewayAdapter, type LLMGatewayRequest, type LLMGatewayResult, type ProviderRetryAdvice, providerErrorLabel, SPEND_LIMIT_REACHED, spendLimitReached } from './provider';
import type { ReplyDeltaSink } from '../conversation/reply-stream';
import { OWNER_SKILL_PROCEDURES_LEAD, OWNER_SKILL_SAFEGUARDS, OWNER_TEXT_LEAD, MEMORY_FILES_LEAD } from '../prompt/messaging-behavior';
import { callTimeLeftMs, FIRST_TOKEN_TIMEOUT_MS, MODEL_CALL_TIMEOUT_MS } from './time-budget';

export type AnthropicMessagesClient = Pick<Anthropic, 'messages'>;

export type AnthropicAdapterOptions = Readonly<{
  apiKey?: string;
  timeoutMs?: number;
  client?: AnthropicMessagesClient;
  onResponseMetadata?: (metadata: AnthropicResponseMetadata) => void;
  firstTokenTimeoutMs?: number;
  // WALDO_THINKING_REPLAY: replay each round's thinking blocks within a turn's tool loop.
  replayThinking?: boolean;
}>;

export type AnthropicResponseMetadata = Readonly<{
  response_id: string;
  model: ModelName;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  stop_reason: string | null;
}>;

// Claude at the LLMGatewayAdapter seam (Messages API), primary or fallback as WALDO_MODEL_PROVIDER decides. Sampling parameters stay off the wire: current Claude
// models reject them.
// Thinking (Anthropic's thinking guide): when a request returns tool results, the thinking blocks of that assistant turn go
// back complete and unmodified, and a dropped block loses its reasoning without an error. Preserved thinking binds each block
// to the `system`, `tools` and earlier messages that came before it; `tool_choice`, effort and cache markers are outside that
// check. With replayThinking the adapter replays every round's thinking as produced, and the tool loop keeps the same tools
// through its closing round. Each request sends the same thinking setting, with prefix_mismatch_behavior "drop_block": a
// turn that still edits its own prefix (a steer folded into the owner's message, cleared results, a skill appended to the
// system prompt) loses the reasoning after the edit for that request instead of failing it with a 400, and every drop is
// logged by reason. Without it, thinking is never replayed and the next round reasons afresh.
export class AnthropicMessagesAdapter implements LLMGatewayAdapter {
  private readonly client: AnthropicMessagesClient | undefined;
  private readonly timeoutMs: number;
  private readonly missingKey: boolean;
  private readonly onResponseMetadata: ((metadata: AnthropicResponseMetadata) => void) | undefined;
  private readonly firstTokenTimeoutMs: number;
  private readonly replayThinking: boolean;

  constructor(options: AnthropicAdapterOptions) {
    this.timeoutMs = options.timeoutMs ?? MODEL_CALL_TIMEOUT_MS;
    this.firstTokenTimeoutMs = options.firstTokenTimeoutMs ?? FIRST_TOKEN_TIMEOUT_MS;
    this.onResponseMetadata = options.onResponseMetadata;
    this.replayThinking = options.replayThinking === true;
    this.missingKey = options.apiKey !== undefined ? !validModelCredential(options.apiKey) : options.client === undefined;
    // The provider's attempt plan is the one retry owner; see OpenAIResponsesAdapter.
    this.client = this.missingKey ? undefined : options.client ?? new Anthropic({
      apiKey: options.apiKey,
      maxRetries: 0,
      timeout: this.timeoutMs,
    });
  }

  async complete(input: LLMGatewayRequest): Promise<LLMGatewayResult> {
    if (PROVIDER_OF[input.request.model] !== ANTHROPIC_PROVIDER || input.step.provider !== ANTHROPIC_PROVIDER) {
      return { ok: false, code: 'invalid_args', error: 'Anthropic adapter received an unsupported route' };
    }
    if (this.missingKey || this.client === undefined) {
      return { ok: false, code: 'auth_failed', error: 'ANTHROPIC_API_KEY is unavailable' };
    }
    const wire = messagesInput(input.request, this.replayThinking);
    // Not a bad request: another provider may have a wire for the file, so the route can move on to it.
    if (wire === null) {
      return { ok: false, code: 'invalid_args', error: 'Anthropic adapter received an attachment type it cannot send', unsendable: true };
    }
    const cached = input.step.cache === 'anthropic_native';
    const { messages: rendered, historyEnd, ownMessage } = wire;
    const scheduled = input.request.cache_profile === 'scheduled';
    const ownerKeep = scheduled && input.request.owner_cache_minutes === true ? MINUTES : HOUR;
    const turnEffort = cached ? effortInTurn(input.request) : undefined;
    const marked = cached
      ? withMessageBreakpoints(rendered, filesAt(input.request.system) > 0 ? 2 : 3, scheduled ? (at) => at <= historyEnd ? ownerKeep : MINUTES : () => HOUR)
      : rendered;
    const messages = turnEffort ? withTurnEffort(marked, ownMessage, turnEffort.own) : marked;

    input.runScope?.admit();
    const controller = new AbortController();
    const abortRun = () => controller.abort();
    input.runScope?.signal.addEventListener('abort', abortRun, { once: true });
    const timeout = setTimeout(() => controller.abort(), Math.max(0, Math.min(this.timeoutMs, callTimeLeftMs(input.runScope))));
    const startedAt = Date.now();
    // Declared outside the try: a search-only response was billed even when its continuation then fails.
    const searched: Anthropic.ContentBlock[] = [];
    const searchSpent = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_write_input_tokens: 0, cache_write_1h_input_tokens: 0 };
    try {
      const body: Anthropic.MessageCreateParamsNonStreaming = {
        model: input.request.model,
        max_tokens: input.request.max_tokens,
        ...(input.request.system ? { system: systemPrompt(input.request.system, cached, input.request.system_owner_from, ownerKeep) } : {}),
        messages,
        ...toolsParams(input.request),
        ...outputConfig(turnEffort ? { ...input.request, reasoning_effort: turnEffort.base } : input.request),
        ...(this.replayThinking ? { thinking: BOUND_THINKING } : {}),
      };
      const client = this.client;
      const betas = [...(this.replayThinking ? [THINKING_BINDING_BETA] : []), ...(turnEffort ? [TURN_EFFORT_BETA] : [])];
      const headers = betas.length ? { 'anthropic-beta': betas.join(',') } : undefined;
      let ttftMs: number | undefined;
      const send = async (params: Anthropic.MessageCreateParamsNonStreaming) => {
        let message: Anthropic.Message;
        if (!input.stream) message = await client.messages.create(params, { signal: controller.signal, ...(headers ? { headers } : {}) });
        else {
          // Only a call with a usable provider ahead (the provider decides) has somewhere to go when the first token is late;
          // without one the call keeps its whole limit, as an unstreamed call does.
          const streamed = await streamedMessage(client, params, controller, input.stream, input.failoverAhead ? this.firstTokenTimeoutMs : undefined, headers);
          ttftMs ??= streamed.ttftMs;
          message = streamed.message;
        }
        if (this.replayThinking) logDroppedThinking(message, input.request.model);
        return message;
      };
      let response = await send(body);
      // A response that only searched for tools (the server paused its turn) has not answered yet. The tool search guide
      // continues it by sending its content back as the assistant's turn; the searched blocks lead the answer's own, so a
      // later round replays the whole turn.
      for (let continuation = 0; continuation < SEARCH_CONTINUATIONS && onlySearched(response); continuation += 1) {
        searched.push(...response.content);
        searchSpent.input_tokens += response.usage.input_tokens + (response.usage.cache_read_input_tokens ?? 0) + (response.usage.cache_creation_input_tokens ?? 0);
        searchSpent.output_tokens += response.usage.output_tokens;
        searchSpent.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
        searchSpent.cache_write_input_tokens += response.usage.cache_creation_input_tokens ?? 0;
        searchSpent.cache_write_1h_input_tokens += response.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
        response = await send({ ...body, messages: [...messages, { role: 'assistant', content: searched as Anthropic.ContentBlockParam[] }] });
      }
      const text = response.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n').trim();
      const toolCalls: LLMToolCall[] = response.content.flatMap((block) => block.type === 'tool_use'
        ? [{ call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) }]
        : []);
      // Anthropic's input_tokens excludes cached tokens; the seam reports the whole prompt, cache reads and writes inside it.
      const written = searchSpent.cache_write_input_tokens + (response.usage.cache_creation_input_tokens ?? 0);
      const writtenHour = searchSpent.cache_write_1h_input_tokens + (response.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
      const spent = {
        input_tokens: searchSpent.input_tokens + response.usage.input_tokens + (response.usage.cache_read_input_tokens ?? 0) + (response.usage.cache_creation_input_tokens ?? 0),
        output_tokens: searchSpent.output_tokens + response.usage.output_tokens,
        cache_read_input_tokens: searchSpent.cache_read_input_tokens + (response.usage.cache_read_input_tokens ?? 0),
        ...(written > 0 ? { cache_write_input_tokens: written } : {}),
        ...(writtenHour > 0 ? { cache_write_1h_input_tokens: writtenHour } : {}),
      };
      const truncated = response.stop_reason === 'max_tokens' || response.stop_reason === 'model_context_window_exceeded';
      // A refusal fails whatever it wrote before declining, so the route moves on. Only the policy category crosses into
      // the trace; the explanation can quote the request.
      if (response.stop_reason === 'refusal') return { ok: false, code: 'rejected', error: `Anthropic refused the request (${response.stop_details?.category ?? 'uncategorised'})`, spent };
      const quietEnd = text.length === 0 && toolCalls.length === 0 && input.request.may_end_quietly === true && response.stop_reason === 'end_turn';
      if (text.length === 0 && toolCalls.length === 0 && !quietEnd) {
        if (truncated) return { ok: false, code: 'oversize', error: `Anthropic output incomplete: ${response.stop_reason}`, spent };
        return { ok: false, code: 'transient', error: 'Anthropic returned empty output', spent };
      }
      const parsed = {
        model: input.request.model,
        text,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...spent,
        output_items: [...searched, ...response.content].map((block) => ({ type: block.type, [OUTPUT_ITEM_PROVIDER]: ANTHROPIC_PROVIDER, block: block as unknown as Record<string, unknown> })),
        latency_ms: Date.now() - startedAt,
        ...(truncated ? { truncated: true } : {}),
        ...(quietEnd ? { quiet_end: true as const } : {}),
        ...(ttftMs === undefined ? {} : { ttft_ms: ttftMs }),
      };
      this.onResponseMetadata?.({
        response_id: response.id,
        model: input.request.model,
        input_tokens: parsed.input_tokens,
        output_tokens: parsed.output_tokens,
        latency_ms: parsed.latency_ms,
        stop_reason: response.stop_reason,
      });
      return { ok: true, data: parsed };
    } catch (error) {
      if (error instanceof FirstTokenTimeout) return { ok: false, code: 'transient', error: 'Anthropic first token timed out', retry: { allowed: false }, firstTokenLate: true, ...(searched.length > 0 ? { spent: searchSpent } : {}) };
      // Only identifiers cross into the trace (status, the API's error type); the provider's message can quote the request.
      // A failure with no HTTP answer (a refused connection, a client fault) names its error class, so the reason is never blank.
      const status = error instanceof Anthropic.APIError && typeof error.status === 'number' ? error.status : undefined;
      const outOfSpend = error instanceof Anthropic.APIError && spendLimitReached(error.type, error.message);
      const errorType = outOfSpend ? SPEND_LIMIT_REACHED : error instanceof Anthropic.APIError && typeof error.type === 'string' ? providerErrorLabel(error.type) : undefined;
      const detail = ` (${[status, errorType].filter((part) => part !== undefined).join(' ') || (error instanceof Error ? error.constructor.name : typeof error)})`;
      const retry = error instanceof Anthropic.APIError ? retryAdvice(error.headers) : undefined;
      const wireRejected = error instanceof Anthropic.APIError && error.status === 400 && !outOfSpend;
      return { ok: false, code: outOfSpend ? 'auth_failed' : anthropicErrorCode(error), error: `Anthropic request failed${detail}`, ...(status !== undefined ? { status } : {}), ...(errorType !== undefined ? { errorType } : {}), ...(retry ? { retry } : {}), ...(wireRejected ? { wireRejected: true } : {}), ...(searched.length > 0 ? { spent: searchSpent } : {}) };
    } finally {
      clearTimeout(timeout);
      input.runScope?.signal.removeEventListener('abort', abortRun);
    }
  }
}

class FirstTokenTimeout extends Error {}

// One request, streamed. Text blocks stream to the reply as they are written, a later text block after a line break so the
// shown text stays a prefix of the reply's joined text; thinking and tool blocks never do, and a tool call after streamed
// text takes it back. The final message is the one the unstreamed call returns, so everything after this reads one shape.
// With `firstTokenMs`, a model that has opened no content block by then (a thinking block counts) is abandoned; `ttftMs`
// is the time to that first block.
async function streamedMessage(client: AnthropicMessagesClient, body: Anthropic.MessageCreateParamsNonStreaming, controller: AbortController, sink: ReplyDeltaSink, firstTokenMs?: number, headers?: Record<string, string>): Promise<Readonly<{ message: Anthropic.Message; ttftMs?: number }>> {
  const sentAt = Date.now();
  let ttftMs: number | undefined, late = false;
  const watchdog = firstTokenMs === undefined ? undefined : setTimeout(() => { late = true; controller.abort(); }, firstTokenMs);
  try {
    const stream = client.messages.stream(body, { signal: controller.signal, ...(headers ? { headers } : {}) });
    let textBlock: number | null = null, streamed = false;
    for await (const event of stream) {
      if (event.type === 'content_block_start') {
        if (ttftMs === undefined) {
          ttftMs = Date.now() - sentAt;
          clearTimeout(watchdog);
        }
        if (event.content_block.type === 'text') {
          if (streamed) sink.delta('\n');
          textBlock = event.index;
        } else {
          textBlock = null;
          if (event.content_block.type === 'tool_use' && streamed) {
            streamed = false;
            sink.retract();
          }
        }
      } else if (event.type === 'content_block_delta' && event.index === textBlock && event.delta.type === 'text_delta') {
        streamed = true;
        sink.delta(event.delta.text);
      }
    }
    return { message: await stream.finalMessage(), ...(ttftMs === undefined ? {} : { ttftMs }) };
  } catch (error) {
    throw late ? new FirstTokenTimeout() : error;
  } finally {
    clearTimeout(watchdog);
  }
}

// The preserved-thinking controls (Anthropic's prefix-check guide): the beta header adds block_binding and the response's
// input_transformations. block_binding is accepted with adaptive thinking only, which every roster Claude model runs.
const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01';
const BOUND_THINKING = { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } as unknown as Anthropic.ThinkingConfigParam;

// One content-free line per response that dropped replayed thinking, by the API's reason: a share that stays high means the
// turn still edits its own prefix, and replay buys nothing there.
function logDroppedThinking(message: Anthropic.Message, model: ModelName): void {
  const entries = (message as { input_transformations?: ReadonlyArray<{ type?: unknown; reason?: unknown }> }).input_transformations ?? [];
  const reasons = new Map<string, number>();
  for (const entry of entries) {
    if (entry.type !== 'thinking_dropped') continue;
    const reason = typeof entry.reason === 'string' ? entry.reason : 'unknown';
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of reasons) console.log(JSON.stringify({ hop: 'anthropic_thinking_dropped', ok: false, code: reason, model, count }));
}

// Each continuation is a billed call; past this many a response that keeps only searching fails as an empty one does, and
// the provider's attempt plan decides what follows.
const SEARCH_CONTINUATIONS = 2;
const onlySearched = (response: Anthropic.Message): boolean => response.stop_reason !== 'max_tokens'
  && response.content.some((block) => (block.type as string) === 'tool_search_tool_result')
  && response.content.every((block) => ['server_tool_use', 'tool_search_tool_result', 'thinking', 'redacted_thinking'].includes(block.type as string));

// A skill loaded mid-turn appends its procedures after the stable head, so the breakpoint stays on the head: the tools and
// the head remain a cached prefix on the next round, and the procedures are read through the rolling message breakpoints.
// The two blocks join to the exact system text; anything that is not the head plus the procedures stays one block.
// The head is kept an hour: the next request that shares it, an owner's next message or the next scheduled run, often comes
// past a five-minute entry. The API wants a longer-lived marker ahead of shorter ones, and the head comes before every
// message marker. ownerFrom is where the request says the owner's own text starts; without it the owner lead is searched for.
const HOUR: Anthropic.CacheControlEphemeral = { type: 'ephemeral', ttl: '1h' };
const MINUTES: Anthropic.CacheControlEphemeral = { type: 'ephemeral' };
export function systemPrompt(system: string, cached: boolean, ownerFrom?: number, filesKeep: Anthropic.CacheControlEphemeral = HOUR): Anthropic.MessageCreateParams['system'] {
  if (!cached) return system;
  const files = filesAt(system);
  if (files > 0) return withMemoryFiles(system, files, filesKeep);
  const ownerAt = ownerFrom === undefined ? system.indexOf(`\n\n${OWNER_TEXT_LEAD}`) : ownerFrom < system.length ? ownerFrom : -1;
  // One system marker, on the head every owner shares; the owner's own text follows uncached by that marker and is
  // read through the rolling message breakpoints.
  if (ownerAt > 0) return [{ type: 'text', text: system.slice(0, ownerAt), cache_control: HOUR }, { type: 'text', text: system.slice(ownerAt) }];
  const split = system.endsWith(OWNER_SKILL_SAFEGUARDS) ? system.indexOf(`\n\n${OWNER_SKILL_PROCEDURES_LEAD}`) : -1;
  if (split <= 0) return [{ type: 'text', text: system, cache_control: HOUR }];
  return [{ type: 'text', text: system.slice(0, split), cache_control: HOUR }, { type: 'text', text: system.slice(split) }];
}

// The owner's memory files stand between the shared head and the owner's own text, each part joined back to the
// exact system text. Head and files carry a marker each, an hour like the head alone (files five minutes when no run is due
// within the hour), so a run that changed no file reads both back from cache; the rolling message markers drop to two to keep four in all.
const filesAt = (system: string | undefined): number => system?.indexOf(`\n\n${MEMORY_FILES_LEAD}`) ?? -1;
function withMemoryFiles(system: string, files: number, filesKeep: Anthropic.CacheControlEphemeral): Anthropic.TextBlockParam[] {
  const owner = system.indexOf(`\n\n${OWNER_TEXT_LEAD}`, files);
  return [
    { type: 'text', text: system.slice(0, files), cache_control: HOUR },
    { type: 'text', text: system.slice(files, owner > files ? owner : undefined), cache_control: filesKeep },
    ...(owner > files ? [{ type: 'text' as const, text: system.slice(owner) }] : []),
  ];
}

// Rolling breakpoints beside the system one, four in all as the API allows. A round appends two messages, so the last
// message the previous request marked is marked again and read back exactly, however many blocks the round added; a
// turn's first round marks the end of the history, which the next turn's request still starts with. A chat's markers last
// an hour, as its head does, so the owner's next message reads that history back. A scheduled run's history end lasts an
// hour too, for the next run; its own context and rounds are read only by its later rounds, seconds apart, so they last
// five minutes. Hour markers always come first, as the API wants. Thinking and server tool blocks take no marker, so the
// last block of a type that does is marked. Blocks are copied: a replayed block is the stored output item itself.
const MARKABLE: ReadonlySet<string> = new Set(['text', 'image', 'document', 'tool_use', 'tool_result']);
function withMessageBreakpoints(messages: readonly Anthropic.MessageParam[], count: 2 | 3, lifetime: (at: number) => Anthropic.CacheControlEphemeral): Anthropic.MessageParam[] {
  let before = 0;
  return messages.map((message, index) => {
    const first = before;
    before += typeof message.content === 'string' ? 1 : message.content.length;
    if (index < messages.length - count || typeof message.content === 'string') return message;
    const content = [...message.content];
    for (let at = content.length - 1; at >= 0; at -= 1) {
      if (!MARKABLE.has(content[at]!.type)) continue;
      content[at] = { ...content[at], cache_control: lifetime(first + at) } as Anthropic.ContentBlockParam;
      return { ...message, content };
    }
    return message;
  });
}

const IMAGE_TYPES = new Set<Anthropic.Base64ImageSource['media_type']>(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
// Files whose bytes are text go as plain-text documents; the Messages API has no block for office formats.
const TEXT_FILE_TYPES = new Set(['application/json', 'application/xml']);
const utf8 = (base64: string): string => new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));

function attachmentBlock(file: LLMAttachment): Anthropic.ContentBlockParam | null {
  if (file.kind === 'image' && IMAGE_TYPES.has(file.mime_type as Anthropic.Base64ImageSource['media_type'])) {
    return { type: 'image', source: { type: 'base64', media_type: file.mime_type as Anthropic.Base64ImageSource['media_type'], data: file.data_base64 } };
  }
  if (file.kind === 'file' && file.mime_type === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data_base64 }, title: file.filename };
  }
  if (file.kind === 'file' && (file.mime_type.startsWith('text/') || TEXT_FILE_TYPES.has(file.mime_type))) {
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: utf8(file.data_base64) }, title: file.filename };
  }
  return null;
}

// Null when an attachment has no Messages API block; the caller refuses the request before any call.
// historyEnd is the index, counted over every block of every message, of the last block the history gave, before the
// request's current message; -1 when there is no history.
function messagesInput(request: LLMRequest, replayThinking: boolean): Readonly<{ messages: Anthropic.MessageParam[]; historyEnd: number; ownMessage: number }> | null {
  const history: Array<{ role: 'user' | 'assistant'; content: Anthropic.ContentBlockParam[] }> = [];
  // Roles alternate on the wire: consecutive same-role entries join one message as separate blocks.
  const add = (role: 'user' | 'assistant', block: Anthropic.ContentBlockParam) => {
    const last = history[history.length - 1];
    if (last && last.role === role) last.content.push(block);
    else history.push({ role, content: [block] });
  };
  let historyEnd = -1;
  for (const [index, message] of request.messages.entries()) {
    if (index === request.messages.length - 1) historyEnd = history.reduce((blocks, entry) => blocks + entry.content.length, 0) - 1;
    // An earlier reply's own calls, each followed by its result, then its words.
    for (const turn of message.prior_rounds ?? []) { add('assistant', toolUse(turn)); add('user', toolResult(turn)); }
    // The Messages API refuses an empty text block, so an empty entry is left out rather than sent (or cache-marked).
    if (message.content.trim().length === 0) continue;
    add(message.role, { type: 'text', text: message.content });
  }
  const ownMessage = history.length - 1;
  const files: Anthropic.ContentBlockParam[] = [];
  for (const file of request.attachments ?? []) {
    const block = attachmentBlock(file);
    if (block === null) return null;
    files.push(block);
  }
  if (files.length > 0) {
    const lastUser = history.map((message) => message.role).lastIndexOf('user');
    if (lastUser === -1) history.push({ role: 'user', content: files });
    else history[lastUser]!.content.push(...files);
  }
  for (const round of toolRounds(request.tool_turns ?? [])) {
    // The round's own tool calls and words are replayed from the blocks the model produced; a round another provider
    // ran, or one recorded without them, is rebuilt from its call records.
    // With tool search on and tools offered, the search call and its result go back unchanged, as the tool search guide
    // requires; a closing round declares no deferred tools, so it leaves them out and its calls stay plain tool_use.
    // With replayThinking the round's thinking blocks go back in place and unmodified, empty ones included.
    const searchReplay = request.tool_search !== undefined && request.tools !== undefined;
    const replayed = round.prior.flatMap((item): Anthropic.ContentBlockParam[] => {
      if (outputItemProvider(item) !== ANTHROPIC_PROVIDER) return [];
      const block = item.block as Anthropic.ContentBlock | undefined;
      const kind = block?.type as string | undefined;
      return kind === 'tool_use' || kind === 'text' || (searchReplay && (kind === 'server_tool_use' || kind === 'tool_search_tool_result'))
        || (replayThinking && (kind === 'thinking' || kind === 'redacted_thinking')) ? [block as Anthropic.ContentBlockParam] : [];
    });
    const covered = new Set(replayed.flatMap((block) => block.type === 'tool_use' ? [block.id] : []));
    history.push({
      role: 'assistant',
      content: [
        ...replayed,
        ...round.turns.filter((turn) => !covered.has(turn.call.call_id)).map(toolUse),
      ],
    });
    history.push({ role: 'user', content: round.turns.map(toolResult) });
  }
  return { messages: history, historyEnd, ownMessage };
}

// The effort a call asks for rides its own turn, not the request: a top-level effort is part of every message's cache key
// (the caching guide's invalidation hierarchy), so a run asking for more thought than the owner's chat would read none of
// the chat's history back. The request keeps the model's own effort, the one the chat sends, and an effort-only system
// message after the call's own message sets the effort for its reply (beta mid-conversation-output-config-2026-07-01, on
// these models with thinking on, which they always run here). Later rounds send it again in the same place.
const TURN_EFFORT_BETA = 'mid-conversation-output-config-2026-07-01';
const TURN_EFFORT_MODELS: ReadonlySet<string> = new Set([ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL]);
const effortInTurn = (request: LLMRequest): Readonly<{ base: NonNullable<LLMRequest['reasoning_effort']>; own: NonNullable<LLMRequest['reasoning_effort']> }> | undefined => {
  const base = MODEL_REASONING[request.model]?.effort;
  return base && request.reasoning_effort && request.reasoning_effort !== base && TURN_EFFORT_MODELS.has(request.model) ? { base, own: request.reasoning_effort } : undefined;
};
const withTurnEffort = (messages: readonly Anthropic.MessageParam[], own: number, effort: string): Anthropic.MessageParam[] =>
  [...messages.slice(0, own + 1), { role: 'system', content: [], output_config: { effort } } as unknown as Anthropic.MessageParam, ...messages.slice(own + 1)];

const historyRounds = (request: LLMRequest): readonly LLMHistoryRound[] => request.messages.flatMap((message) => message.prior_rounds ?? []);
const toolUse = (turn: LLMHistoryRound): Anthropic.ToolUseBlockParam => ({ type: 'tool_use', id: turn.call.call_id, name: turn.call.name, input: toolInput(turn.call.arguments) });
const toolResult = (turn: LLMHistoryRound): Anthropic.ToolResultBlockParam => ({ type: 'tool_result', tool_use_id: turn.call.call_id, content: turn.output });

// A turn carrying the model's output items opens a round; the parallel calls that follow it belong to that round. A turn
// whose items were not kept carries an empty list, and still opens its round.
function toolRounds(turns: readonly LLMToolTurn[]): Array<{ prior: readonly Record<string, unknown>[]; turns: LLMToolTurn[] }> {
  const rounds: Array<{ prior: readonly Record<string, unknown>[]; turns: LLMToolTurn[] }> = [];
  for (const turn of turns) {
    const current = rounds[rounds.length - 1];
    if (current === undefined || turn.prior_items !== undefined) rounds.push({ prior: turn.prior_items ?? [], turns: [turn] });
    else current.turns.push(turn);
  }
  return rounds;
}

function toolInput(args: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(args || '{}');
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

// A deferred tool the replayed history calls without the search result that loaded it goes up front: a round another
// provider ran is rebuilt as plain tool_use, and a trimmed history can drop the round whose search loaded it. Only then
// does the list change; a turn on this provider alone replays its searches.
function calledWithoutLoading(request: LLMRequest): Set<string> {
  const loaded = new Set<string>();
  const called = new Set<string>();
  const rebuilt = new Set<string>();
  for (const round of toolRounds(request.tool_turns ?? [])) {
    const blocks = round.prior.flatMap((item) => outputItemProvider(item) === ANTHROPIC_PROVIDER && item.block ? [item.block as { type?: unknown; id?: unknown; content?: { tool_references?: Array<{ tool_name?: unknown }> } }] : []);
    for (const block of blocks) {
      if (block.type !== 'tool_search_tool_result') continue;
      for (const reference of block.content?.tool_references ?? []) if (typeof reference.tool_name === 'string') loaded.add(reference.tool_name);
    }
    const replayed = new Set(blocks.flatMap((block) => block.type === 'tool_use' && typeof block.id === 'string' ? [block.id] : []));
    for (const turn of round.turns) {
      called.add(turn.call.name);
      if (!replayed.has(turn.call.call_id)) rebuilt.add(turn.call.name);
    }
  }
  for (const turn of historyRounds(request)) { called.add(turn.call.name); rebuilt.add(turn.call.name); }
  return new Set([...called].filter((name) => rebuilt.has(name) || !loaded.has(name)));
}

// A request that replays tool blocks must define their tools. When the turn has withdrawn them for its closing round,
// the replayed names are declared with an empty schema and the model is told not to call them.
// With tool search on (the tool search tool guide), deferred tools carry defer_loading and stay out of the prompt until
// the BM25 search tool loads them; core tools and the search tool load up front. Schemas stay non-strict here: strict tool
// use allows at most 20 strict tools, 24 optional parameters and 16 union parameters per request, which the brain's
// tool list exceeds.
function toolsParams(request: LLMRequest): Pick<Anthropic.MessageCreateParams, 'tools' | 'tool_choice'> {
  if (request.tools) {
    const called = request.tool_search ? calledWithoutLoading(request) : new Set<string>();
    const tools = request.tools.map((tool): Anthropic.Tool => ({
      name: tool.name, description: tool.description, input_schema: { ...tool.parameters, type: 'object' },
      ...(request.tool_search && tool.defer_loading && !called.has(tool.name) ? { defer_loading: true } : {}),
    }));
    if (!request.tool_search || !request.tools.some((tool) => tool.defer_loading)) return { tools };
    // The installed SDK types the search tool and defer_loading only on the beta surface; the Messages API takes them.
    return { tools: [{ type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' } as unknown as Anthropic.Tool, ...tools] };
  }
  const replayed = [...new Set([...(request.tool_turns ?? []), ...historyRounds(request)].map((turn) => turn.call.name))];
  if (replayed.length === 0) return {};
  return {
    tools: replayed.map((name): Anthropic.Tool => ({ name, description: 'Not offered this round.', input_schema: { type: 'object' } })),
    tool_choice: { type: 'none' },
  };
}

// The structured-output guide: a raw schema with numeric, string-length or item-count bounds is refused with a 400, so,
// as the SDK's own helpers do, each such bound moves into its field's description and the caller's parser enforces it.
// Enums, const, required and additionalProperties are supported and stay.
const REFUSED_BOUNDS: ReadonlySet<string> = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'uniqueItems']);
function acceptedSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(acceptedSchema);
  if (node === null || typeof node !== 'object') return node;
  const kept: Record<string, unknown> = {};
  const moved: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (REFUSED_BOUNDS.has(key) || (key === 'minItems' && typeof value === 'number' && value > 1)) moved.push(`${key}: ${JSON.stringify(value)}`);
    else if (key === 'enum' || key === 'const' || value === null || typeof value !== 'object') kept[key] = value;
    // A map of named schemas: its keys are field names, never keywords.
    else if (key === 'properties' || key === '$defs' || key === 'definitions') kept[key] = Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, acceptedSchema(schema)]));
    else kept[key] = acceptedSchema(value);
  }
  if (moved.length === 0) return kept;
  const note = `{${moved.join(', ')}}`;
  return { ...kept, description: typeof kept.description === 'string' ? `${kept.description}\n\n${note}` : note };
}

function outputConfig(request: LLMRequest): Pick<Anthropic.MessageCreateParams, 'output_config'> {
  const config: Anthropic.OutputConfig = {
    ...(request.reasoning_effort ? { effort: request.reasoning_effort } : {}),
    ...(request.response_format ? { format: { type: 'json_schema', schema: acceptedSchema(request.response_format.schema) as Record<string, unknown> } } : {}),
  };
  return Object.keys(config).length > 0 ? { output_config: config } : {};
}

// The retry headers the Anthropic SDK reads: retry-after-ms, else retry-after in seconds or as a date, and x-should-retry.
function retryAdvice(headers: Headers | undefined): ProviderRetryAdvice | undefined {
  if (!headers) return undefined;
  const millis = Number.parseFloat(headers.get('retry-after-ms') ?? '');
  const after = headers.get('retry-after');
  const seconds = Number.parseFloat(after ?? '');
  const afterMs = millis > 0 ? millis : after === null ? undefined : Number.isNaN(seconds) ? Date.parse(after) - Date.now() : seconds * 1000;
  const flag = headers.get('x-should-retry');
  const advice = {
    ...(afterMs !== undefined && Number.isFinite(afterMs) ? { afterMs } : {}),
    ...(flag === 'true' || flag === 'false' ? { allowed: flag === 'true' } : {}),
  };
  return Object.keys(advice).length > 0 ? advice : undefined;
}

function anthropicErrorCode(error: unknown): 'auth_failed' | 'not_found' | 'rate_limited' | 'oversize' | 'invalid_args' | 'transient' {
  if (error instanceof Error && error.name === 'AbortError') return 'transient';
  const status = error instanceof Anthropic.APIError ? error.status : undefined;
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 404) return 'not_found';
  if (status === 413) return 'oversize';
  if (status === 429) return 'rate_limited';
  if (status === 400) return 'invalid_args';
  // 5xx, 529 overloaded, a transport failure and an aborted call: a second try can succeed.
  return 'transient';
}
