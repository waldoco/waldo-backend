import { ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, OPENAI_GPT_6_1_SOL_MODEL, OPENAI_GPT_6_1_TERRA_MODEL, OPENAI_GPT_6_LUNA_MODEL, WORKERS_AI_BGE_M3_EMBEDDING_MODEL, WORKERS_AI_GEMMA_4_26B_MODEL, type TurnModelUsage } from '@waldo/contracts';
import type { SpentTokens } from './provider';

// USD per 1M tokens, standard tier. The one place model prices live; update from
// https://developers.openai.com/api/docs/pricing when OpenAI changes them and from
// https://platform.claude.com/docs/en/about-claude/pricing when Anthropic does (both checked 2026-10-30), and from
// https://developers.cloudflare.com/workers-ai/platform/pricing/ when Cloudflare does (checked 2026-10-31). Workers AI has no
// prompt cache, so its reads and writes bill as plain input; an embedding model bills its input tokens only.
// cacheWrite is the rate for prompt tokens written to the cache, billed instead of input: OpenAI's default 30-minute write
// (the adapter sets no longer lifetime) and Anthropic's 5-minute write (the adapter's ephemeral marks). cacheWrite1h is
// Anthropic's one-hour write (`ttl: '1h'`, twice input); a model without it bills every write at cacheWrite.
// Haiku 5.5 bills a whole call at its long-prompt card once the prompt, cache reads and writes included, passes 100K tokens.
// Not modelled: OpenAI bills >272K input tokens at 2x input / 1.5x output.
const PRICES: Readonly<Record<string, Readonly<{ input: number; cachedInput: number; cacheWrite: number; cacheWrite1h?: number; output: number }>>> = {
  [OPENAI_GPT_6_LUNA_MODEL]: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  [OPENAI_GPT_6_1_SOL_MODEL]: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  [OPENAI_GPT_6_1_TERRA_MODEL]: { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 },
  [ANTHROPIC_CLAUDE_OPUS_5_5_MODEL]: { input: 4, cachedInput: 0.2, cacheWrite: 5, cacheWrite1h: 8, output: 20 },
  [ANTHROPIC_CLAUDE_SONNET_5_5_MODEL]: { input: 2, cachedInput: 0.1, cacheWrite: 2.5, cacheWrite1h: 4, output: 10 },
  [ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL]: { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2, output: 0.5 },
  [WORKERS_AI_GEMMA_4_26B_MODEL]: { input: 0.1, cachedInput: 0.1, cacheWrite: 0.1, output: 0.3 },
  [WORKERS_AI_BGE_M3_EMBEDDING_MODEL]: { input: 0.012, cachedInput: 0.012, cacheWrite: 0.012, output: 0 },
};

const LONG_PROMPT_PRICES: Readonly<Record<string, Readonly<{ aboveTokens: number; input: number; cachedInput: number; cacheWrite: number; cacheWrite1h?: number; output: number }>>> = {
  [ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL]: { aboveTokens: 100_000, input: 0.5, cachedInput: 0.05, cacheWrite: 0.625, cacheWrite1h: 1, output: 2.5 },
};

// Hosted web search bills per call on top of tokens ("Web search (all models)" on the pricing page above). Its search
// content tokens bill at model rates; this assumes they arrive in the call's reported input tokens.
const WEB_SEARCH_USD_PER_CALL = 10 / 1_000;

export type ModelUsage = TurnModelUsage;
// input is the uncached input and the cache reads; cache_write the tokens written to the cache, which bill only at the write rate.
export type ModelCost = Readonly<{ input: number; cache_write?: number; output: number; web_search?: number; total: number }>;

// A call's usage as the ledger and logs price it, from the tokens its provider reported. Every caller converts through here,
// so the one-hour share of the cache writes is never dropped and billed at the five-minute rate.
export const usageOf = (model: string, spent: SpentTokens, web_searches = 0): ModelUsage => ({
  model, input: spent.input_tokens, output: spent.output_tokens, cached: spent.cache_read_input_tokens,
  ...(spent.cache_write_input_tokens ? { cache_write: spent.cache_write_input_tokens } : {}),
  ...(spent.cache_write_1h_input_tokens ? { cache_write_1h: spent.cache_write_1h_input_tokens } : {}),
  web_searches,
});

// Uncached input: the whole prompt less its cache reads and writes, never below zero.
export const uncachedInput = ({ input, cached, cache_write = 0 }: Pick<ModelUsage, 'input' | 'cached' | 'cache_write'>): number => Math.max(0, input - cached - cache_write);

// A provider that reports more reads and writes than the whole prompt broke the assumption that usage.input includes them.
export const usageAnomalous = ({ input, cached, cache_write = 0 }: Pick<ModelUsage, 'input' | 'cached' | 'cache_write'>): boolean => input < cached + cache_write;

// usage.input is the whole prompt, cache reads and cache writes inside it.
export const modelCost = ({ model, input, output, cached, cache_write = 0, cache_write_1h = 0, web_searches = 0 }: ModelUsage): ModelCost | null => {
  const long = LONG_PROMPT_PRICES[model];
  const price = long && input > long.aboveTokens ? long : PRICES[model];
  if (!price) return null;
  const inputUsd = (uncachedInput({ input, cached, cache_write }) * price.input + cached * price.cachedInput) / 1e6;
  const hour = Math.min(cache_write_1h, cache_write);
  const writeUsd = ((cache_write - hour) * price.cacheWrite + hour * (price.cacheWrite1h ?? price.cacheWrite)) / 1e6;
  const outputUsd = (output * price.output) / 1e6;
  const searchUsd = web_searches * WEB_SEARCH_USD_PER_CALL;
  return {
    input: inputUsd, ...(cache_write > 0 ? { cache_write: writeUsd } : {}), output: outputUsd,
    ...(web_searches > 0 ? { web_search: searchUsd } : {}), total: inputUsd + writeUsd + outputUsd + searchUsd,
  };
};
