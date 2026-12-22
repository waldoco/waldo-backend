import { usableContextTokens, WALDO_CHAT_MODEL, type ConversationModelMessage, type ModelName } from '@waldo/contracts';

// The bound on a chat's history: a token-aware rolling window over the assembled messages with a defined overflow behavior
// (drop oldest, never fail), so a long conversation never ends a turn with a provider error.
// UTF-8 bytes per input token, for every count of a request: the history cuts, the call ceilings and the logged estimate, so
// a budget means the tokens it names. 2.8, not 4: the request is mostly JSON, tool schemas, ids and markup, and on staging a
// fixed 4 read 24k where the provider counted 34k. A constant on purpose: a cut point that moved between turns would break
// the cached prefix. No tokenizer in the hot path; each message adds a small framing overhead.
export const BYTES_PER_TOKEN_EST = 2.8;
export const estimatedTokens = (bytes: number): number => Math.ceil(bytes / BYTES_PER_TOKEN_EST);

// What a chat's history may hold. On a large window this is a cost choice, not the window: every turn re-sends the history
// and input is billed per token, so it is raised (WALDO_HISTORY_BUDGET_TOKENS) once cost per turn is measured. A model with
// a smaller window holds history to half of what it can read, leaving the rest to the system prompt, tools and the turn.
export const HISTORY_TOKENS = 120_000;
export const conversationInputBudgetTokens = (model: ModelName = WALDO_CHAT_MODEL, cap: number = HISTORY_TOKENS): number =>
  Math.min(cap, Math.floor(usableContextTokens(model) / 2));
export const CONVERSATION_INPUT_BUDGET_TOKENS = conversationInputBudgetTokens();

export const estimateMessageTokens = (message: ConversationModelMessage): number =>
  estimatedTokens(new TextEncoder().encode(message.content).byteLength) + 8;

export type ConversationWindowStats = Readonly<{
  kept: number;
  dropped: number;
  estimated_tokens: number;
  budget_tokens: number;
}>;

// Keeps the newest messages that fit the budget, oldest dropped first. The final message (the
// current owner turn) is always kept even if it alone exceeds the budget - overflow degrades to
// a shorter window, never to a failed turn.
export const windowModelMessages = (
  messages: readonly ConversationModelMessage[],
  budgetTokens: number = CONVERSATION_INPUT_BUDGET_TOKENS,
): Readonly<{ messages: readonly ConversationModelMessage[]; stats: ConversationWindowStats }> => {
  let tokens = 0;
  let firstKept = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const cost = estimateMessageTokens(messages[index]!);
    if (index < messages.length - 1 && tokens + cost > budgetTokens) break;
    tokens += cost;
    firstKept = index;
  }
  const kept = messages.slice(firstKept);
  return {
    messages: kept,
    stats: { kept: kept.length, dropped: messages.length - kept.length, estimated_tokens: tokens, budget_tokens: budgetTokens },
  };
};

// A provider reads a request back from its cache only up to the first byte that differs, so a window that drops its oldest
// row every turn makes every turn a full miss. The stepped window holds its start: it keeps the rows from `from` while they
// fit the budget, and past it cuts once, keeping the rows that fit in `target` of the budget, so the turns until the next cut all
// begin with the same rows. The newest row is the message being answered, not history: it is always kept and never counted, so a
// run that brings a long mail reads the same history as one that brings a line (the whole call has its own ceiling).
// Returns the index of the first row kept.
export const steppedWindowStart = (costs: readonly number[], budgetTokens: number, from: number, target: number): number => {
  const history = costs.slice(0, -1), after = (start: number) => history.slice(start).reduce((sum, cost) => sum + cost, 0);
  if (after(0) <= budgetTokens) return 0;
  if (from > 0 && from < costs.length && after(from) <= budgetTokens) return from;
  let start = history.length, tokens = 0;
  const limit = budgetTokens * target;
  while (start > 0 && tokens + costs[start - 1]! <= limit) tokens += costs[--start]!;
  return start;
};
