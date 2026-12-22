import {
  ANTHROPIC_PROVIDER,
  DEFAULT_MODEL_PROVIDER,
  modelProviderSchema,
  OPENAI_PROVIDER,
  OWNER_MODELS,
  PROVIDER_OF,
  routingPolicySchema,
  type GatewayStep,
  type ModelName,
  type ModelProvider,
  type RoutingPolicy,
} from '@waldo/contracts';
import { AnthropicMessagesAdapter } from './anthropic';
import { validModelCredential } from './credential-shape';
import { OpenAIResponsesAdapter, type OpenAIResponseMetadata } from './openai';
import { withCallCeiling } from './call-ceiling';
import { routedGateway, type CircuitBreaker, type LLMAttempt, type LLMGatewayAdapter } from './provider';
import type { ContextBudget } from '../conversation/context-budget';

// What the owner responder needs to reach the model providers: the OpenAI key alone (callers that predate the second
// provider), or every provider's key. Credentials stay here and in the adapters; they never reach a prompt, a trace or a store.
// `primary` is the provider the deploy chose to run the owner path (WALDO_MODEL_PROVIDER); absent, the default one.
// `floorReply` lets the owner's own turn answer once every provider has failed. As a promise, it keeps the message for a
// later answer and returns the reply that says by when (the brain's retry job); `true` answers MODEL_UNREACHABLE_REPLY, for
// a host that keeps and answers failed messages itself. Off, a failed turn ends the way it always did.
// `health` is the owner's provider breaker, kept by the owner's Durable Object so misses count across turns and channels;
// without it each responder starts with every provider closed.
// `text` is the message as the model read it, with any words someone else wrote in their labelled blocks; `taint` is
// 'external' when the turn carried such words, so a retry of it runs under the same taint; `flagged` when the model had
// flagged stranger content in it as malicious, so the retry starts under the same flag.
export type FloorTurn = Readonly<{ traceId: string; conversationRef: string; surface: string; text: string; taint: 'external' | null; flagged?: true; messageRef?: string; receivedAt: number }>;
export type FloorPromise = Readonly<{ promise(turn: FloorTurn): string }>;
// toolSearch: the brain's reply loads core tools up front and the rest through the provider's tool search, with strict
// schemas where the provider allows them. Off by default until a staging smoke shows both providers take the request.
// toolLoader 'harness': the reply loads core tools up front and the rest through the harness's own find_tools and use_tool
// (tools/loader.ts), on any provider. It wins over toolSearch.
// onAttempts: told every model call's attempts, so a provider that refused the key is noticed whichever call met it.
// held: true while the owner may not spend on models (an open owner before their agreements); each owner-path model call asks
// it first. A task worker builds its own access, so its owner fences the claim instead.
export type OwnerModelAccess = Readonly<{ openaiApiKey: string; anthropicApiKey?: string; primary?: ModelProvider; floorReply?: boolean | FloorPromise; health?: CircuitBreaker; toolSearch?: boolean; toolLoader?: 'harness';
  // The owner's own medicine labels as they stored them, which a reply may repeat as said (delivery-gate/dosing-fence.ts).
  ownerSources?: () => Promise<readonly string[]>;
  // The deploy's context budget; absent, the default one (CONTEXT_BUDGET). Each call is measured against its ceiling, and an
  // owner turn clears its tool results down to the latest few past a size, and every one but the newest round's once they
  // would carry the call past the ceiling.
  contextBudget?: Pick<ContextBudget, 'ceilingTokens' | 'clearAtChars' | 'keepLatest'>;
  // WALDO_THINKING_REPLAY: Claude's thinking is replayed through a turn's tool loop, which keeps one tool list to its close.
  thinkingReplay?: boolean;
  // WALDO_STRONG_ROLES: the runs that decide something or write memory run on the chat model, planning runs at
  // PLANNING_EFFORT (owner-turn.ts names which).
  strongRoles?: boolean;
  // True while the owner's month is past the spend line and the work running is Waldo's own (llm/cost-ledger.ts spendSmall):
  // every model call of that run goes to the auxiliary model, routed as the run's main model. The owner's own turns never ask.
  spendSmall?: () => boolean;
  // False when no run of the owner's is due within the hour: a run Waldo starts then keeps the owner's cache five minutes.
  cacheHour?: () => boolean;
  onAttempts?: (attempts: readonly LLMAttempt[]) => void; held?: () => Promise<boolean> }>;

export const ownerModelAccess = (access: string | OwnerModelAccess): OwnerModelAccess =>
  typeof access === 'string' ? { openaiApiKey: access } : access;

// The deploy's WALDO_MODEL_PROVIDER: openai or anthropic exactly; anything else is the default provider. A set value it does
// not recognise is logged once per value, since a mistyped rollback would otherwise silently stay on the default.
const unrecognisedProviders = new Set<string>();
export const modelProviderSetting = (value: string | undefined): ModelProvider => {
  const parsed = modelProviderSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (value && !unrecognisedProviders.has(value)) {
    unrecognisedProviders.add(value);
    console.warn(JSON.stringify({ hop: 'model_provider_unrecognised', ok: false, detail: `WALDO_MODEL_PROVIDER is not anthropic or openai; the owner path runs on ${DEFAULT_MODEL_PROVIDER}` }));
  }
  return DEFAULT_MODEL_PROVIDER;
};

const otherProvider = (provider: ModelProvider): ModelProvider => provider === ANTHROPIC_PROVIDER ? OPENAI_PROVIDER : ANTHROPIC_PROVIDER;
const keyOf = (access: OwnerModelAccess, provider: ModelProvider): string | undefined => provider === ANTHROPIC_PROVIDER ? access.anthropicApiKey : access.openaiApiKey;

// The provider and models the owner path runs on: the chosen provider, unless only the other one has a usable key. A
// chosen provider without its key would fail every first step and open its breaker, so the deployed one runs instead.
export const ownerModels = (access: OwnerModelAccess): Readonly<{ provider: ModelProvider; chat: ModelName; auxiliary: ModelName }> => {
  const chosen = access.primary ?? DEFAULT_MODEL_PROVIDER;
  const provider = !validModelCredential(keyOf(access, chosen)) && validModelCredential(keyOf(access, otherProvider(chosen))) ? otherProvider(chosen) : chosen;
  return { provider, ...OWNER_MODELS[provider] };
};

// The owner's own turns on Claude get its system prompt and latest messages cached provider-side (Anthropic caches only
// what a request marks) and room for its thinking in the output cap; every other step keeps the provider's default.
const ownerStep = (model: ModelName, chat: boolean): GatewayStep & { max_tokens: number } => PROVIDER_OF[model] === ANTHROPIC_PROVIDER && chat
  ? { provider: ANTHROPIC_PROVIDER, model, cache: 'anthropic_native', max_tokens: 16_000 }
  : { provider: PROVIDER_OF[model], model, cache: 'none', max_tokens: 4096 };

// One cache key for every owner: OpenAI keeps the cache apart by key, and every owner's request begins with the same tools and
// instructions. An owner's own text and history match only a request that repeats them byte for byte.
export const OWNER_CACHE_KEY = 'waldo:owners';

// The floor of the owner's own turns, read when no provider could answer.
export const MODEL_UNREACHABLE_REPLY = "I can't reach my model right now. I've kept your message and will answer as soon as I can.";

// Every owner-path route: its model, then the other provider when its key is deployed, then the floor. Without a usable
// key the route has no fallback step at all, so nothing counts it as a provider ahead and the route is exactly the
// single-provider route. A call on the responder's chat model falls to the other provider's chat model; every other call
// (side jobs on the auxiliary model) falls to the other provider's small model. `small` is Waldo's own work past the spend
// line: the auxiliary model takes the main model's step (its cache and output room) and still falls to the small model, so an
// outage of one provider never moves that work back to a full-price model.
//
// The floor stays 'template' on every route: the routes run under the user_message trigger, and the routing contract
// keeps user-facing triggers on the template (ADR-0069 §4). Only the owner's own reply passes a renderTemplate, so a side
// job that exhausts its route fails as template_unavailable and its caller treats that as deferred work.
export const ownerRoutePolicy = (primary: ModelName, chatModel: ModelName, access: OwnerModelAccess, small = false): RoutingPolicy => {
  const chat = small || primary === chatModel;
  const second = otherProvider(PROVIDER_OF[primary] === ANTHROPIC_PROVIDER ? ANTHROPIC_PROVIDER : OPENAI_PROVIDER);
  return routingPolicySchema.parse({
    routes: [{
      trigger: 'user_message',
      primary: ownerStep(primary, chat),
      fallback: validModelCredential(keyOf(access, second)) ? [ownerStep(chat && !small ? OWNER_MODELS[second].chat : OWNER_MODELS[second].auxiliary, chat)] : [],
      floor: 'template',
    }],
    escalation: [],
    template_fallback: true,
  });
};

// One gateway for the owner path: each attempt is held to its model's window, then goes to its step's provider. A provider
// whose key is not deployed fails its step as auth_failed without a network call, so the route reaches the floor as fast
// as it did with one provider.
export const ownerModelGateway = (access: OwnerModelAccess, options: Readonly<{
  timeoutMs?: number;
  onOpenAIMetadata?: (metadata: OpenAIResponseMetadata) => void;
}> = {}): LLMGatewayAdapter => {
  const timeout = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs };
  return withCallCeiling(routedGateway({
    [OPENAI_PROVIDER]: new OpenAIResponsesAdapter({ apiKey: access.openaiApiKey, ...timeout, ...(options.onOpenAIMetadata ? { onResponseMetadata: options.onOpenAIMetadata } : {}) }),
    [ANTHROPIC_PROVIDER]: new AnthropicMessagesAdapter({ ...(access.anthropicApiKey === undefined ? {} : { apiKey: access.anthropicApiKey }), ...timeout, ...(access.thinkingReplay ? { replayThinking: true } : {}) }),
  }));
};
