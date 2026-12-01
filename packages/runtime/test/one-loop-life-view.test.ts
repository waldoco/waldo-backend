import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { claimsLifeView } from '../src/memory/life-view';

// The life model is the owner's existing claims and constellation, read as one map.
describe('life view over claims', () => {
  it('lists the owner\'s own words first, Waldo\'s readings after, and goals apart', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('life-view-1')), (_i, state) => {
      const store = claimStore(state.storage.sql);
      const at = '2026-11-29T10:00:00.000Z';
      store.add({ kind: 'preference', text: 'Likes early meetings', source: 'inferred', evidence: 'calendar' }, at);
      store.add({ kind: 'fact', text: 'Vegetarian', source: 'stated', evidence: 'chat' }, at);
      store.add({ kind: 'goal', text: 'Run a half marathon in March', source: 'stated', evidence: 'onboarding' }, at);
      const view = claimsLifeView(store);
      const summary = view.summary();
      expect(summary.indexOf('Vegetarian')).toBeLessThan(summary.indexOf('Likes early meetings'));
      expect(summary).toContain("Waldo's reading");
      expect(summary).not.toContain('half marathon');
      expect(view.goals()).toBe('- Run a half marathon in March');
    });
  });
  it('says so when there is nothing yet', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('life-view-2')), (_i, state) => {
      expect(claimsLifeView(claimStore(state.storage.sql)).summary()).toBe('Life model: nothing yet.');
    });
  });
});
