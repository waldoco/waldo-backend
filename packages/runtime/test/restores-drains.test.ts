import { describe, expect, it } from 'vitest';
import { FLUSH_INSTRUCTION, MIGRATION_INSTRUCTION, NIGHTLY_MEMORY_INSTRUCTION, SOURCE_MEMORY_INSTRUCTION } from '../src/memory/claims';
import { RESTORES_DRAINS_MEMORY_RULE } from '../src/memory/restores-drains';

// Who or what restores or drains the owner is theirs to say. On the owner's own turn, remember already stores only what a
// verbatim owner quote grounds; the background passes may also write Waldo's own reads, so each of them carries the rule that
// keeps this to the owner's words. What counts is the model's judgment; code only makes sure each pass is told.
describe('who restores or drains the owner', () => {
  it('reaches every background memory pass', () => {
    for (const [name, rules] of Object.entries({ NIGHTLY_MEMORY_INSTRUCTION, SOURCE_MEMORY_INSTRUCTION, FLUSH_INSTRUCTION, MIGRATION_INSTRUCTION })) {
      expect(String(rules), name).toContain(RESTORES_DRAINS_MEMORY_RULE);
    }
  });

  it('keeps it to the owner\'s own words and names what it is never inferred from', () => {
    expect(RESTORES_DRAINS_MEMORY_RULE).toMatch(/own words/);
    for (const source of ['calendar', 'messages', 'health']) expect(RESTORES_DRAINS_MEMORY_RULE).toContain(source);
  });
});
