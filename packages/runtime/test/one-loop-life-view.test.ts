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
  it('says how many spots and goals it does not show, and where to read them', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('life-view-3')), (_i, state) => {
      const store = claimStore(state.storage.sql);
      const at = '2026-11-29T10:00:00.000Z';
      for (let n = 1; n <= 45; n += 1) store.add({ kind: 'fact', text: `Fact number ${n}`, source: 'inferred', evidence: 'calendar' }, at);
      for (let n = 1; n <= 14; n += 1) store.add({ kind: 'goal', text: `Goal number ${n}`, source: 'stated', evidence: 'chat' }, at);
      const view = claimsLifeView(store);
      const summary = view.summary();
      expect(summary).toContain('5 more spots');
      expect(summary).toContain('read_memory');
      expect(summary).not.toContain('search_memory');
      expect(view.goals()).toContain('2 more goals');
      expect(view.goals()).toContain('read_memory');
    });
  });
  it('shows the whole life model, with no notice, when it fits', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('life-view-4')), (_i, state) => {
      const store = claimStore(state.storage.sql);
      store.add({ kind: 'fact', text: 'Vegetarian', source: 'stated', evidence: 'chat' }, '2026-11-29T10:00:00.000Z');
      expect(claimsLifeView(store).summary()).not.toContain('more spots');
    });
  });
});
