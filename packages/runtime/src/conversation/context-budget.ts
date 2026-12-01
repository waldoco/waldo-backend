import { usableContextTokens, WALDO_CHAT_MODEL, type ModelName } from '@waldo/contracts';
import { BYTES_PER_TOKEN_EST, conversationInputBudgetTokens, HISTORY_TOKENS } from './window';

// The sizes that bound an owner turn's context. The ceilings are the active model's usable window, from its spec, so the
// harness behaves the same on any model; the rest are deploy settings in WALDO_SWITCHES, each fixed for a deploy, so the
// provider's cache of the stable prefix holds between turns. A setting that is not a valid size of its kind reads as the
// default, rather than stopping every owner object over one typo; ignoredSettings names those for the log, and
// context-budget.test.ts holds both deployed configs to valid values.
export type ContextBudget = Readonly<{
  // A chat's history: HISTORY_TOKENS or its setting, never past half the model's usable window.
  historyTokens: number;
  // What a call's whole input may reach: the model's usable window.
  chatCeilingTokens: number;
  jobCeilingTokens: number;
  hardCeilingTokens: number;
  // The share of the history budget a stepped cut keeps.
  steppedTarget: number;
  // Past as many characters of tool results as the history holds, every result but the latest few is cleared, as
  // Anthropic's tool result clearing does; and the characters of standing orders and of quests a turn reads.
  clearAtChars: number;
  keepLatest: number;
  standingOrdersChars: number;
  questsChars: number;
  // WHATS_NEW: the characters of quoted product copy an owner turn's "what's new" section reads.
  whatsNewChars: number;
}>;

type Setting = 'historyTokens' | 'steppedTarget' | 'keepLatest' | 'standingOrdersChars' | 'questsChars' | 'whatsNewChars';
const DEFAULTS: Readonly<Record<Setting, number>> = { historyTokens: HISTORY_TOKENS, steppedTarget: 0.5, keepLatest: 3, standingOrdersChars: 3_000, questsChars: 3_000, whatsNewChars: 1_200 };

export const CONTEXT_BUDGET_SETTINGS: Readonly<Record<Setting, string>> = {
  historyTokens: 'WALDO_HISTORY_BUDGET_TOKENS', steppedTarget: 'WALDO_STEPPED_WINDOW_TARGET', keepLatest: 'WALDO_TOOL_RESULTS_KEEP_LATEST',
  standingOrdersChars: 'WALDO_STANDING_ORDERS_CHARS', questsChars: 'WALDO_QUESTS_CHARS', whatsNewChars: 'WALDO_WHATS_NEW_CHARS',
};

const valid = (key: Setting, value: number): boolean =>
  key === 'steppedTarget' ? value > 0 && value <= 1 : Number.isSafeInteger(value) && value > 0;

const read = (env: object, key: Setting): number | undefined => {
  const raw = (env as Readonly<Record<string, unknown>>)[CONTEXT_BUDGET_SETTINGS[key]], value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return valid(key, value) ? value : undefined;
};
const KEYS = Object.keys(CONTEXT_BUDGET_SETTINGS) as Setting[];

export const contextBudget = (env: object, model: ModelName = WALDO_CHAT_MODEL): ContextBudget => {
  const set = Object.fromEntries(KEYS.map((key) => [key, read(env, key) ?? DEFAULTS[key]])) as Record<Setting, number>;
  const usable = usableContextTokens(model), historyTokens = conversationInputBudgetTokens(model, set.historyTokens);
  return { ...set, historyTokens, chatCeilingTokens: usable, jobCeilingTokens: usable, hardCeilingTokens: usable, clearAtChars: Math.floor(historyTokens * BYTES_PER_TOKEN_EST) };
};

export const CONTEXT_BUDGET: ContextBudget = contextBudget({});

// The settings a deploy set to a value that is not a valid size, and so read as their defaults.
export const ignoredSettings = (env: object): readonly string[] =>
  KEYS.filter((key) => (env as Readonly<Record<string, unknown>>)[CONTEXT_BUDGET_SETTINGS[key]] !== undefined && read(env, key) === undefined).map((key) => CONTEXT_BUDGET_SETTINGS[key]);
