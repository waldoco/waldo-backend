import { z } from 'zod';
import {
  ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL,
  ANTHROPIC_CLAUDE_OPUS_5_5_MODEL,
  ANTHROPIC_CLAUDE_SONNET_5_5_MODEL,
  OPENAI_GPT_6_1_SOL_MODEL,
  OPENAI_GPT_6_1_TERRA_MODEL,
  OPENAI_GPT_6_LUNA_MODEL,
  WORKERS_AI_GEMMA_4_26B_MODEL,
  modelNameSchema,
} from './roster';
import type { ModelName } from './roster';

// Dynamic per-model context budgets (owner decision 2026-09-26): budgets derive from the
// deployed model's REAL context window instead of one fixed hand-picked number. The fixed
// schema max values (SANITISE_DESTINATION_POLICIES.*.max_chars, llmToolTurnSchema.output max)
// stay as hard wire ceilings; a derived budget may only TIGHTEN below them, never loosen above -
// fail-closed semantics preserved, and current models keep today's effective behavior.

// Chars-per-token estimate for char budgets. 4 chars/token is the English approximation only: denser text can carry more
// tokens than a char budget implies, so a char budget is not a token bound. The token bound is the runtime's call ceiling,
// which counts every request's bytes at a measured, denser rate before it is sent; the provider's own refusal of an
// oversize request is the last fence, and it fails the call rather than cutting it.
export const BUDGET_CHARS_PER_TOKEN = 4 as const;

export const modelContextSpecSchema = z.strictObject({
  context_window_tokens: z.int().positive(),
  output_reserve_tokens: z.int().positive(),
  safety_margin_tokens: z.int().nonnegative(),
});
export type ModelContextSpec = z.infer<typeof modelContextSpecSchema>;

// Sources (verified 2026-09-26; keyed by the roster constants, which own the identifiers):
// - OPENAI_GPT_6_LUNA_MODEL: OpenAI model page - 1,050,000 context, 128,000 max output
//   (developers.openai.com/api/docs/models/<id>, verified 2026-09-28).
// - OPENAI_GPT_6_1_SOL_MODEL: OpenAI model page - 1,050,000 context, 128,000 max output (same URL shape).
// - OPENAI_GPT_6_1_TERRA_MODEL: same page shape - 1,050,000 context, 128,000 max output (verified 2026-10-27).
// - ANTHROPIC_CLAUDE_OPUS_5_5_MODEL: Anthropic models doc - 1M context window, 128k max output
//   (platform.claude.com/docs/en/about-claude/models, checked 2026-10-20).
// - ANTHROPIC_CLAUDE_SONNET_5_5_MODEL: same doc - 1M context window, 128k max output (checked 2026-10-27).
// - ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL: same doc - 1M context window, 128k max output.
// - WORKERS_AI_GEMMA_4_26B_MODEL: Workers AI model page not publicly documented at this
//   revision - conservative 128k-window assumption, marked for correction against the
//   Workers AI dashboard before this model ever routes production traffic.
export const MODEL_CONTEXT_SPECS = {
  [WORKERS_AI_GEMMA_4_26B_MODEL]: {
    context_window_tokens: 131_072,
    output_reserve_tokens: 8_192,
    safety_margin_tokens: 8_192,
  },
  [ANTHROPIC_CLAUDE_OPUS_5_5_MODEL]: {
    context_window_tokens: 1_000_000,
    output_reserve_tokens: 128_000,
    safety_margin_tokens: 16_384,
  },
  [ANTHROPIC_CLAUDE_SONNET_5_5_MODEL]: {
    context_window_tokens: 1_000_000,
    output_reserve_tokens: 128_000,
    safety_margin_tokens: 16_384,
  },
  [ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL]: {
    context_window_tokens: 1_000_000,
    output_reserve_tokens: 128_000,
    safety_margin_tokens: 16_384,
  },
  [OPENAI_GPT_6_LUNA_MODEL]: {
    context_window_tokens: 1_050_000,
    output_reserve_tokens: 128_000,
    safety_margin_tokens: 8_192,
  },
  [OPENAI_GPT_6_1_SOL_MODEL]: {
    context_window_tokens: 1_050_000,
    output_reserve_tokens: 128_000,
    safety_margin_tokens: 8_192,
  },
  [OPENAI_GPT_6_1_TERRA_MODEL]: {
    context_window_tokens: 1_050_000,
    output_reserve_tokens: 128_000,
    safety_margin_tokens: 8_192,
  },
} as const satisfies Readonly<Record<ModelName, ModelContextSpec>>;

// Every roster model must carry a spec - a roster addition without a budget entry fails here at
// compile time, not in production.
const _specCoverage: Readonly<Record<ModelName, ModelContextSpec>> = MODEL_CONTEXT_SPECS;
void _specCoverage;
void modelNameSchema;

// The tokens a request to this model may carry: its window less the output it may write and the spec's safety margin.
export const usableContextTokens = (model: ModelName): number => {
  const spec = MODEL_CONTEXT_SPECS[model];
  return Math.max(spec.context_window_tokens - spec.output_reserve_tokens - spec.safety_margin_tokens, 0);
};

// Effective char budget for one sanitise destination on one request model. TIGHTEN-ONLY by
// construction: the result never exceeds the destination's pinned wire ceiling. A model whose
// usable window exceeds the ceiling keeps today's behavior exactly; a smaller-window model gets
// a proportionally tighter budget instead of a fixed number invented once for the biggest model.
export const deriveContextBudgetChars = (model: ModelName, wireCeilingChars: number): number =>
  Math.min(usableContextTokens(model) * BUDGET_CHARS_PER_TOKEN, wireCeilingChars);
