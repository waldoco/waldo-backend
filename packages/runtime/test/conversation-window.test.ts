import { describe, expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, usableContextTokens, WORKERS_AI_GEMMA_4_26B_MODEL } from '@waldo/contracts';
import { CONVERSATION_INPUT_BUDGET_TOKENS, conversationInputBudgetTokens, estimateMessageTokens, HISTORY_TOKENS, windowModelMessages } from '../src/conversation/window';

const msg = (chars: number, role: 'user' | 'assistant' = 'user') => ({ role, content: 'x'.repeat(chars) });

describe('conversation input window (F1)', () => {
  it('estimates tokens from UTF-8 bytes with framing overhead', () => {
    expect(estimateMessageTokens({ role: 'user', content: '' })).toBe(8);
    // 400 bytes at 2.8 bytes per token is 143 tokens, plus 8 of framing.
    expect(estimateMessageTokens(msg(400))).toBe(151);
    expect(estimateMessageTokens(msg(100))).toBeLessThan(estimateMessageTokens(msg(400)));
  });

  it('keeps the whole history when it fits the budget', () => {
    const messages = [msg(100), msg(200, 'assistant'), msg(300)];
    const { messages: kept, stats } = windowModelMessages(messages, 10_000);
    expect(kept).toEqual(messages);
    expect(stats).toEqual({ kept: 3, dropped: 0, estimated_tokens: 8 + 36 + 8 + 72 + 8 + 108, budget_tokens: 10_000 });
  });

  it('drops oldest entries first when over budget and reports the drop', () => {
    const messages = [msg(4000), msg(4000, 'assistant'), msg(400)];
    // 4000 bytes ~= 1437 tokens each; budget 2100 fits the newest two only.
    const { messages: kept, stats } = windowModelMessages(messages, 2_100);
    expect(kept).toEqual(messages.slice(1));
    expect(stats.dropped).toBe(1);
    expect(stats.kept).toBe(2);
  });

  it('never drops the final message even when it alone exceeds the budget', () => {
    const messages = [msg(400), msg(80_000)];
    const { messages: kept, stats } = windowModelMessages(messages, 1_000);
    expect(kept).toEqual([messages[1]]);
    expect(stats.dropped).toBe(1);
  });

  it('handles empty and single-message histories', () => {
    expect(windowModelMessages([], 100).stats).toMatchObject({ kept: 0, dropped: 0 });
    expect(windowModelMessages([msg(40)], 100).messages).toHaveLength(1);
  });

  it('holds history to the cost choice on a large window, and to half the usable window on a small one', () => {
    expect(HISTORY_TOKENS).toBe(120_000);
    expect(CONVERSATION_INPUT_BUDGET_TOKENS).toBe(HISTORY_TOKENS);
    expect(conversationInputBudgetTokens(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL)).toBe(120_000);
    expect(conversationInputBudgetTokens(WORKERS_AI_GEMMA_4_26B_MODEL)).toBe(Math.floor(usableContextTokens(WORKERS_AI_GEMMA_4_26B_MODEL) / 2));
    expect(conversationInputBudgetTokens(ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, 200_000)).toBe(200_000);
    expect(conversationInputBudgetTokens(WORKERS_AI_GEMMA_4_26B_MODEL, 200_000)).toBe(Math.floor(usableContextTokens(WORKERS_AI_GEMMA_4_26B_MODEL) / 2));
  });
});
