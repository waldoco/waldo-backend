import { describe, expect, it } from 'vitest';
import { systemPrompt } from '../src/llm/anthropic';
import { OWNER_TEXT_LEAD } from '../src/prompt/messaging-behavior';
import { assembleTurnPrompt } from '../src/prompt/turn-prompt';

const build = (orders: string, ownerSplit: boolean) => assembleTurnPrompt({
  ownerSplit, room: () => 100_000,
  instructions: { behavior: 'Shared behaviour for every owner.', skillCatalog: 'skills: a, b', orders, reasons: undefined, procedure: undefined } as never,
  facts: { clock: 'now' } as never,
}).system;

describe('ONE_LOOP cache marker', () => {
  it('puts the single system marker before the owner\'s own text, so two owners share the cached head', () => {
    const [a, b] = [build('Always cc Sam.', true), build('Never book before 10.', true)].map(text => systemPrompt(text, true, false) as { text: string; cache_control?: unknown }[]);
    expect(a![0]!.text).toBe(b![0]!.text);
    expect(a![0]!.cache_control).toBeDefined();
    expect(a![1]!.cache_control).toBeUndefined();
    expect(a![1]!.text.startsWith(`\n\n${OWNER_TEXT_LEAD}`)).toBe(true);
    expect(a!.map(block => block.text).join('')).toBe(build('Always cc Sam.', true));
  });
  it('leaves the old single block with the switch off', () => {
    const blocks = systemPrompt(build('Always cc Sam.', false), true, false) as { text: string }[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).not.toContain(OWNER_TEXT_LEAD);
  });
});
