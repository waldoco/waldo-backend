import { describe, expect, it } from 'vitest';
import { systemPrompt } from '../src/llm/anthropic';
import { OWNER_TEXT_LEAD } from '../src/prompt/messaging-behavior';
import { assembleTurnPrompt } from '../src/prompt/turn-prompt';

const build = (orders: string, ownerSplit: boolean) => assembleTurnPrompt({
  ownerSplit, room: () => 100_000,
  instructions: { behavior: 'Shared behaviour for every owner.', skillCatalog: 'skills: a, b', orders, reasons: undefined, procedure: undefined } as never,
  facts: { clock: 'now' } as never,
}).system;

describe('the loop cache marker', () => {
  it('puts the single system marker before the owner\'s own text, so two owners share the cached head', () => {
    const [a, b] = [build('Always cc Sam.', true), build('Never book before 10.', true)].map(text => systemPrompt(text, true) as { text: string; cache_control?: unknown }[]);
    expect(a![0]!.text).toBe(b![0]!.text);
    expect(a![0]!.cache_control).toBeDefined();
    expect(a![1]!.cache_control).toBeUndefined();
    expect(a![1]!.text.startsWith(`\n\n${OWNER_TEXT_LEAD}`)).toBe(true);
    expect(a!.map(block => block.text).join('')).toBe(build('Always cc Sam.', true));
  });
  it('leaves the old single block with the switch off', () => {
    const blocks = systemPrompt(build('Always cc Sam.', false), true) as { text: string }[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).not.toContain(OWNER_TEXT_LEAD);
  });
});

describe('system_owner_from: the marker placed by offset', () => {
  it('splits at the offset the request names, with no sentinel in the text', () => {
    const shared = 'Shared behaviour for every owner.', own = '\n\nAlways cc Sam.';
    const blocks = systemPrompt(shared + own, true, shared.length) as { text: string; cache_control?: unknown }[];
    expect(blocks.map(block => block.text)).toEqual([shared, own]);
    expect(blocks[0]!.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(blocks[1]!.cache_control).toBeUndefined();
  });
  it('gives the same blocks as the sentinel split for a prompt assembled with the owner split', () => {
    const turn = assembleTurnPrompt({ ownerSplit: true, room: () => 100_000, instructions: { behavior: 'Shared behaviour for every owner.', orders: 'Always cc Sam.' }, facts: { clock: 'now' } });
    expect(turn.ownerFrom).toBeGreaterThan(0);
    expect(systemPrompt(turn.system, true, turn.ownerFrom)).toEqual(systemPrompt(turn.system, true));
  });
  it('counts the memory files in the shared part, so the offset still lands on the owner\'s own text', () => {
    const turn = assembleTurnPrompt({ ownerSplit: true, room: () => 100_000, instructions: { behavior: 'Shared.', memoryFiles: 'Files.', orders: 'Always cc Sam.' }, facts: { clock: 'now' } });
    expect(turn.system.slice(0, turn.ownerFrom)).toBe('Shared.\n\nFiles.');
    expect(turn.system.slice(turn.ownerFrom)).toMatch(/^\n\n/);
    expect(turn.system.slice(turn.ownerFrom)).toContain('Always cc Sam.');
  });
  it('names no offset when the owner has no text of their own, or the split is off', () => {
    expect(assembleTurnPrompt({ ownerSplit: true, room: () => 100_000, instructions: { behavior: 'Shared.' }, facts: { clock: 'now' } }).ownerFrom).toBeUndefined();
    expect(assembleTurnPrompt({ ownerSplit: false, room: () => 100_000, instructions: { behavior: 'Shared.', orders: 'Always cc Sam.' }, facts: { clock: 'now' } }).ownerFrom).toBeUndefined();
  });
  it('keeps the whole text one cached block when the offset falls outside it', () => {
    const text = 'Shared behaviour for every owner.';
    for (const at of [text.length, text.length + 10]) {
      const blocks = systemPrompt(text, true, at) as { text: string; cache_control?: unknown }[];
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toEqual({ type: 'text', text, cache_control: { type: 'ephemeral', ttl: '1h' } });
    }
  });
  it('sends the text unmarked when the call is not cached', () => {
    expect(systemPrompt('Shared.\n\nOwn.', false, 7)).toBe('Shared.\n\nOwn.');
  });
});
