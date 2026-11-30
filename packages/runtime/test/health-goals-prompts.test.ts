import { describe, expect, it } from 'vitest';
import { healthNoticePrompt, healthTriggerPrompt, healthTriggerView } from '../src/health/trigger';
import { NIGHTLY_MEMORY_INSTRUCTION } from '../src/memory/claims';

// The owner's stated goals reach every run through the pinned profile block. These pin that the curator keeps them there and
// that the health trigger is asked to weigh them, while the judgment of what serves a goal stays the model's. Every value here
// is synthetic.
const TZ = 'Asia/Kolkata';
const NOW = Date.parse('2026-10-21T03:30:00Z');
const ROW = {
  context: { day: '2026-10-21', recovery: { zone: 'low' }, form: { zone: 'moderate' }, weight: { zone: 'high' }, freshness: 'fresh', compiled_at: '2026-10-21T02:00:00Z', drivers: [] },
  previous: { day: '2026-10-20', recovery_zone: 'good', form_score: 70, weight_zone: 'moderate' },
};

describe('stated goals in the day\'s runs', () => {
  it('the nightly curator keeps stated goals, health and training goals included, in the owner profile block', () => {
    expect(NIGHTLY_MEMORY_INSTRUCTION).toContain('the goals they have stated and still hold (health and training goals included');
  });

  it('the health trigger and the health note weigh a change against the owner\'s goals, and never invent one', () => {
    const view = healthTriggerView(ROW as never, NOW, TZ);
    expect(view).not.toBeNull();
    for (const prompt of [healthTriggerPrompt({ view: view!, items: [], now: NOW, timezone: TZ, feedback: {} }), healthNoticePrompt({ view: view!, now: NOW, timezone: TZ })]) {
      expect(prompt).toContain("The owner's own goals are in their profile in memory");
      expect(prompt).toContain('Never invent a goal they have not stated.');
    }
  });
});
