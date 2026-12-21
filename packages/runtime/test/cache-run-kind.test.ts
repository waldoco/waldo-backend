import { describe, expect, it } from 'vitest';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL } from '@waldo/contracts';
import { adminCostSummarySchema, adminSpend } from '../src/channels/admin-spend';
import { renderAdmin } from '../src/channels/console-admin';
import { costRollupDelta, runKindOf } from '../src/observability/cost-rollup';

describe('cache hit rate per run kind (B18)', () => {
  it('labels a run by a closed kind read off its trace, never the trace itself', () => {
    expect(['tg-12', 'whatsapp-3', 'app-9-reply', 'loop_abc', 'reminder:r1:1797000000000:0', 'task:j1:2', 'intake:onboarding', 'cost:telegram', 'compaction:whatsapp:1', 'mcp']
      .map(runKindOf)).toEqual(['chat', 'chat', 'chat', 'loop', 'loop', 'worker', 'intake', 'other', 'other', 'other']);
  });
  it('carries the cached and cache-write tokens of a model call into its run kind bucket', () => {
    const row = costRollupDelta({ trace: 'loop_1', hop: 'llm_reply', ms: 1, ok: true, usage: { model: ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, input: 1200, output: 50, cached: 900, cache_write: 200 } }, Date.UTC(2026, 10, 30));
    expect(row).toMatchObject({ run_kind: 'loop', input: 1200, cached: 900, cache_write: 200 });
  });
  it('shows the hit rate per run kind beside cost per owner, cached over input, with no owner in the label', () => {
    const summary = adminCostSummarySchema.parse({ rows: [], truncated: false, run_kinds: [
      { run_kind: 'chat', calls: 10, input_tokens: 10_000, cached_tokens: 7_500, cache_write_tokens: 1_000 },
      { run_kind: 'loop', calls: 2, input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0 }] });
    const spend = adminSpend({ owners: [], invites: [] }, summary);
    expect(spend.cache_by_run_kind.map(row => [row.run_kind, row.hit_rate])).toEqual([['chat', 0.75], ['loop', null]]);
    expect(renderAdmin({ owners: [], invites: [] }, 'csrf', { ...spend, total: { usd: 1, calls: 12, input_tokens: 10_000, cached_tokens: 7_500, chat_usd: 1, proactive_usd: 0, worker_usd: 0 } })).toContain('<td>chat</td><td>$0.00</td><td>10</td><td>10000</td><td>7500</td><td>1000</td><td>0</td><td>75%</td>');
    expect(adminCostSummarySchema.safeParse({ rows: [], truncated: false, run_kinds: [{ run_kind: 'owner-123', calls: 1, input_tokens: 1, cached_tokens: 0, cache_write_tokens: 0 }] }).success).toBe(false);
  });
});
