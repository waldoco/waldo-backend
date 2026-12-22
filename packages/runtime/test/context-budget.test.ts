// The sizes that bound an owner turn's context come from the active model's spec. The tunable ones are deploy settings in
// WALDO_SWITCHES; a value that is not a valid size of its kind is read as the default, and both deployed configs carry valid values.
import { describe, expect, it } from 'vitest';
import config from '../wrangler.jsonc?raw';
import { parseJsonc } from '../../../scripts/jsonc.mjs';
import { flatVars } from '../../../scripts/wrangler-vars.mjs';
import { CONTEXT_BUDGET, CONTEXT_BUDGET_SETTINGS, contextBudget, ignoredSettings } from '../src/conversation/context-budget';
import { compactionSettings } from '../src/conversation/compaction';
import { BYTES_PER_TOKEN_EST, steppedWindowStart } from '../src/conversation/window';
import { usableContextTokens, WALDO_CHAT_MODEL, WORKERS_AI_GEMMA_4_26B_MODEL } from '@waldo/contracts';

describe('contextBudget', () => {
  // The model's window bounds every call; history is a cost choice inside it, and a turn's own tool results never clear earlier because the history is shorter.
  it('derives every size from the active model, with history at the cost choice', () => {
    const usable = usableContextTokens(WALDO_CHAT_MODEL);
    expect(CONTEXT_BUDGET).toEqual({
      historyTokens: 120_000, ceilingTokens: usable,
      steppedTarget: 0.5, clearAtChars: Math.floor(120_000 * BYTES_PER_TOKEN_EST), keepLatest: 3, whatsNewChars: 1_200,
    });
    expect(contextBudget({})).toEqual(CONTEXT_BUDGET);
  });

  it('a smaller window holds every size to that window', () => {
    const usable = usableContextTokens(WORKERS_AI_GEMMA_4_26B_MODEL), history = Math.floor(usable / 2);
    expect(contextBudget({ WALDO_HISTORY_BUDGET_TOKENS: '200000' }, WORKERS_AI_GEMMA_4_26B_MODEL)).toMatchObject({
      historyTokens: history, ceilingTokens: usable, clearAtChars: Math.floor(history * BYTES_PER_TOKEN_EST),
    });
  });

  it('reads each tunable size from its own setting', () => {
    const set = { WALDO_HISTORY_BUDGET_TOKENS: '200000', WALDO_STEPPED_WINDOW_TARGET: '0.6', WALDO_TOOL_RESULTS_KEEP_LATEST: '2', WALDO_WHATS_NEW_CHARS: '900' };
    expect(contextBudget(set)).toMatchObject({ historyTokens: 200_000, steppedTarget: 0.6, clearAtChars: CONTEXT_BUDGET.clearAtChars, keepLatest: 2, whatsNewChars: 900 });
    expect(Object.values(CONTEXT_BUDGET_SETTINGS).sort()).toEqual(Object.keys(set).sort());
  });

  it('takes no fixed ceiling or owner-instruction cap from a deploy: a retired setting changes nothing', () => {
    expect(contextBudget({ WALDO_CHAT_CEILING_TOKENS: '36000', WALDO_JOB_CEILING_TOKENS: '20000', WALDO_HARD_CEILING_TOKENS: '64000', WALDO_TOOL_RESULTS_CLEAR_AT_CHARS: '90000',
      WALDO_STANDING_ORDERS_CHARS: '2000', WALDO_QUESTS_CHARS: '1500' })).toEqual(CONTEXT_BUDGET);
  });

  it('reads a value that is not a valid size of its kind as the default', () => {
    for (const bad of ['', 'abc', '0', '-5', '1.5', '22k', 'Infinity', ' ']) {
      expect(contextBudget({ WALDO_HISTORY_BUDGET_TOKENS: bad, WALDO_TOOL_RESULTS_KEEP_LATEST: bad }), bad).toEqual(CONTEXT_BUDGET);
    }
    for (const bad of ['0', '-0.5', '1.5', 'half']) expect(contextBudget({ WALDO_STEPPED_WINDOW_TARGET: bad }).steppedTarget, bad).toBe(0.5);
    expect(contextBudget({ WALDO_STEPPED_WINDOW_TARGET: '1' }).steppedTarget).toBe(1);
  });

  it('names each setting it read as its default because the value was not valid, and no setting that was unset or valid', () => {
    expect(ignoredSettings({})).toEqual([]);
    expect(ignoredSettings({ WALDO_HISTORY_BUDGET_TOKENS: '14000', WALDO_STEPPED_WINDOW_TARGET: '0.6' })).toEqual([]);
    expect(ignoredSettings({ WALDO_HISTORY_BUDGET_TOKENS: '14k', WALDO_TOOL_RESULTS_KEEP_LATEST: '0', WALDO_QUESTS_CHARS: '1500' }))
      .toEqual(['WALDO_HISTORY_BUDGET_TOKENS', 'WALDO_TOOL_RESULTS_KEEP_LATEST']);
  });

  it('both deployed configs carry every setting, each a valid value', () => {
    const parsed = parseJsonc(config) as { vars: Record<string, unknown>; env: Record<string, { vars: Record<string, unknown> }> };
    for (const vars of [flatVars(parsed.vars), flatVars(parsed.env.staging!.vars)] as Record<string, string>[]) {
      for (const name of Object.values(CONTEXT_BUDGET_SETTINGS)) expect(vars[name], name).toBeDefined();
      const read = contextBudget(vars);
      for (const [key, name] of Object.entries(CONTEXT_BUDGET_SETTINGS)) expect(read[key as keyof typeof read], name).toBe(Number(vars[name]));
      // About 25K real tokens after a cut and about 50K at most (the estimate runs about a quarter low), with the older part
      // in the summary: every run rewrites this at the cache-write rate when the owner's last call is over an hour old.
      expect([read.historyTokens, read.steppedTarget]).toEqual([40_000, 0.5]);
      expect(read.clearAtChars).toBe(CONTEXT_BUDGET.clearAtChars);
    }
  });
});

describe('where the turn reads them', () => {
  it('every chat chain is held to the history budget, cut in steps', () => {
    expect(compactionSettings({ WALDO_HISTORY_BUDGET_TOKENS: '140000' })).toMatchObject({ budgetTokens: 140_000, steppedWindow: true });
    expect(compactionSettings({ WALDO_COMPACTION: 'on' })).toMatchObject({ budgetTokens: CONTEXT_BUDGET.historyTokens, steppedWindow: true });
  });

  it('a stepped cut keeps the newest rows that fit in the target share of the budget', () => {
    const costs = Array.from({ length: 20 }, () => 10);
    expect(compactionSettings({ WALDO_STEPPED_WINDOW_TARGET: '0.8' }).steppedTarget).toBe(0.8);
    expect(steppedWindowStart(costs, 100, 0, 0.5)).toBe(14);
    expect(steppedWindowStart(costs, 100, 0, 0.8)).toBe(11);
  });
});
