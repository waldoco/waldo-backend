import { describe, expect, it } from 'vitest';
import {
  BUDGET_CHARS_PER_TOKEN,
  MODEL_CONTEXT_SPECS,
  deriveContextBudgetChars,
  modelContextSpecSchema,
  usableContextTokens,
} from './context-budget';
import { MODEL_CONTEXT_MAX_CHARS } from '../memory/sanitise';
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

describe('MODEL_CONTEXT_SPECS', () => {
  it('covers every roster model exactly', () => {
    expect(Object.keys(MODEL_CONTEXT_SPECS).sort()).toEqual([...modelNameSchema.options].sort());
  });

  it('every spec parses and reserves less than the window', () => {
    for (const spec of Object.values(MODEL_CONTEXT_SPECS)) {
      const parsed = modelContextSpecSchema.parse(spec);
      expect(parsed.output_reserve_tokens + parsed.safety_margin_tokens).toBeLessThan(
        parsed.context_window_tokens,
      );
    }
  });
});

describe('usableContextTokens', () => {
  it('is the window less the output reserve and the safety margin, per model', () => {
    expect(usableContextTokens(WORKERS_AI_GEMMA_4_26B_MODEL)).toBe(131_072 - 8_192 - 8_192);
    expect(usableContextTokens(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL)).toBe(1_000_000 - 128_000 - 16_384);
    expect(usableContextTokens(OPENAI_GPT_6_1_TERRA_MODEL)).toBe(1_050_000 - 128_000 - 8_192);
  });

  it('bounds the model context wire ceiling by the largest window on the roster, not a fixed number', () => {
    const largest = Math.max(...modelNameSchema.options.map(usableContextTokens));
    expect(MODEL_CONTEXT_MAX_CHARS).toBe(largest * BUDGET_CHARS_PER_TOKEN);
    expect(deriveContextBudgetChars(OPENAI_GPT_6_1_TERRA_MODEL, MODEL_CONTEXT_MAX_CHARS)).toBe(usableContextTokens(OPENAI_GPT_6_1_TERRA_MODEL) * BUDGET_CHARS_PER_TOKEN);
    expect(deriveContextBudgetChars(WORKERS_AI_GEMMA_4_26B_MODEL, MODEL_CONTEXT_MAX_CHARS)).toBe(usableContextTokens(WORKERS_AI_GEMMA_4_26B_MODEL) * BUDGET_CHARS_PER_TOKEN);
  });
});

describe('deriveContextBudgetChars', () => {
  it('clamps to the wire ceiling for large-window models (today\'s behavior preserved)', () => {
    // Usable windows here are far above any current wire ceiling, so the derived budget IS
    // the ceiling.
    expect(deriveContextBudgetChars(ANTHROPIC_CLAUDE_OPUS_5_5_MODEL, 32_768)).toBe(32_768);
    expect(deriveContextBudgetChars(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, 32_768)).toBe(32_768);
    expect(deriveContextBudgetChars(ANTHROPIC_CLAUDE_HAIKU_5_5_MODEL, 32_768)).toBe(32_768);
    expect(deriveContextBudgetChars(WORKERS_AI_GEMMA_4_26B_MODEL, 32_768)).toBe(32_768);
    expect(deriveContextBudgetChars(OPENAI_GPT_6_LUNA_MODEL, 32_768)).toBe(32_768);
  });

  it('derives from the model window when the ceiling is not the binding constraint', () => {
    expect(deriveContextBudgetChars(WORKERS_AI_GEMMA_4_26B_MODEL, 1_000_000)).toBe(
      (131_072 - 8_192 - 8_192) * BUDGET_CHARS_PER_TOKEN,
    );
    expect(deriveContextBudgetChars(OPENAI_GPT_6_LUNA_MODEL, 10_000_000)).toBe(
      (1_050_000 - 128_000 - 8_192) * BUDGET_CHARS_PER_TOKEN,
    );
    expect(deriveContextBudgetChars(OPENAI_GPT_6_1_SOL_MODEL, 10_000_000)).toBe(
      (1_050_000 - 128_000 - 8_192) * BUDGET_CHARS_PER_TOKEN,
    );
    expect(deriveContextBudgetChars(OPENAI_GPT_6_1_TERRA_MODEL, 10_000_000)).toBe(
      (1_050_000 - 128_000 - 8_192) * BUDGET_CHARS_PER_TOKEN,
    );
  });

  it('is tighten-only: never exceeds the wire ceiling', () => {
    for (const model of modelNameSchema.options) {
      for (const ceiling of [1_024, 32_768, 65_536, 10_000_000]) {
        expect(deriveContextBudgetChars(model, ceiling)).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('never returns a negative budget', () => {
    for (const model of modelNameSchema.options) {
      expect(deriveContextBudgetChars(model, 1)).toBeGreaterThan(0);
    }
  });
});
