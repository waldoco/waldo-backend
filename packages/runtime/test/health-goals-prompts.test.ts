import { describe, expect, it } from 'vitest';
import { NIGHTLY_MEMORY_INSTRUCTION } from '../src/memory/claims';

// The owner's stated goals reach every run through the pinned profile block. This pins that the curator keeps them there,
// while the judgment of what serves a goal stays the model's.
describe('stated goals in the day\'s runs', () => {
  it('the nightly curator keeps stated goals, health and training goals included, in the owner profile block', () => {
    expect(NIGHTLY_MEMORY_INSTRUCTION).toContain('the goals they have stated and still hold (health and training goals included');
  });
});
