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
// 'external' when the turn carried such words, so a retry of it runs under the same taint.
export type FloorTurn = Readonly<{ traceId: string; conversationRef: string; surface: string; text: string; taint: 'external' | null; messageRef?: string; receivedAt: number }>;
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
  // WALDO_PROMPT_V2: the owner path's behavior prompt version 2 (prompt/messaging-behavior.ts).
  promptV2?: boolean;
  // WALDO_CONTEXT_CAPS: an owner turn clears its tool results down to the latest few once they pass a size.
  contextCaps?: Pick<ContextBudget, 'clearAtChars' | 'keepLatest'>;
  // WALDO_CALL_CEILINGS: each call is measured against its class's ceiling, and an owner turn clears earlier tool results
  // once they would carry the call past the hard ceiling.
  callCeilings?: Pick<ContextBudget, 'chatCeilingTokens' | 'jobCeilingTokens' | 'hardCeilingTokens'>;
  // WALDO_THINKING_REPLAY: Claude's thinking is replayed through a turn's tool loop, which keeps one tool list to its close.
  thinkingReplay?: boolean;
  // WALDO_STRONG_ROLES: the runs that decide something or write memory run on the chat model, planning runs at
  // PLANNING_EFFORT (owner-turn.ts names which).
  strongRoles?: boolean;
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

// The floor of the owner's own turns, read when no provider could answer.
export const MODEL_UNREACHABLE_REPLY = "I can't reach my model right now. I've kept your message and will answer as soon as I can.";

// Every owner-path route: its model, then the other provider when its key is deployed, then the floor. Without a usable
// key the route has no fallback step at all, so nothing counts it as a provider ahead and the route is exactly the
// single-provider route. A call on the responder's chat model falls to the other provider's chat model; every other call
// (side jobs on the auxiliary model) falls to the other provider's small model.
//
// The floor stays 'template' on every route: the routes run under the user_message trigger, and the routing contract
// keeps user-facing triggers on the template (ADR-0069 §4). Only the owner's own reply passes a renderTemplate, so a side
// job that exhausts its route fails as template_unavailable and its caller treats that as deferred work.
export const ownerRoutePolicy = (primary: ModelName, chatModel: ModelName, access: OwnerModelAccess): RoutingPolicy => {
  const chat = primary === chatModel;
  const second = otherProvider(PROVIDER_OF[primary] === ANTHROPIC_PROVIDER ? ANTHROPIC_PROVIDER : OPENAI_PROVIDER);
  return routingPolicySchema.parse({
    routes: [{
      trigger: 'user_message',
      primary: ownerStep(primary, chat),
      fallback: validModelCredential(keyOf(access, second)) ? [ownerStep(chat ? OWNER_MODELS[second].chat : OWNER_MODELS[second].auxiliary, chat)] : [],
      floor: 'template',
    }],
    escalation: [],
    template_fallback: true,
  });
};

// The light model's first step of the owner's reply (WALDO_LIGHT_CHAT): one attempt, with the reply's cache, output capped at
// maxTokens (thinking included), and no fallback of its own. A light step that fails hands the turn to the chat route, whose fallback is the other
// provider's chat model, so an outage never answers the owner on a second light model.
export const lightRoutePolicy = (light: ModelName, maxTokens: number): RoutingPolicy => routingPolicySchema.parse({
  routes: [{ trigger: 'user_message', primary: { ...ownerStep(light, true), max_tokens: maxTokens }, fallback: [], floor: 'template' }],
  escalation: [],
  template_fallback: true,
});

// The strong role's route on a light-chat turn: its model, then its fallback (by default the other provider's chat model)
// when that provider's key is deployed, then the floor. With neither set it is the chat route ownerRoutePolicy builds.
export const strongRoutePolicy = (strong: ModelName, fallback: ModelName | undefined, access: OwnerModelAccess): RoutingPolicy => {
  const second = fallback ?? OWNER_MODELS[otherProvider(PROVIDER_OF[strong] === ANTHROPIC_PROVIDER ? ANTHROPIC_PROVIDER : OPENAI_PROVIDER)].chat;
  const provider = PROVIDER_OF[second] === ANTHROPIC_PROVIDER ? ANTHROPIC_PROVIDER : OPENAI_PROVIDER;
  return routingPolicySchema.parse({
    routes: [{ trigger: 'user_message', primary: ownerStep(strong, true), fallback: second !== strong && validModelCredential(keyOf(access, provider)) ? [ownerStep(second, true)] : [], floor: 'template' }],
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
