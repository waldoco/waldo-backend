import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxFactInputSchema } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';
import { onboardingFact, onboardingProgress } from '../src/inbox/onboarding';
import { loopInboxPort } from '../src/inbox/loop-port';

describe('onboarding events', () => {
  it('records each input once, reports progress as state and counts, and feeds the loop port in words', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-onboarding'));
    await runInDurableObject(stub, async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(onboardingFact('setup', 'q1', 1, { event: 'answer', note: 'Wants to sleep earlier' }));
      inbox.append(onboardingFact('health', 'chunk-1', 2, { event: 'chunk', count: 500 }));
      expect(inbox.append(onboardingFact('health', 'chunk-1', 3, { event: 'chunk', count: 500 })).state).toBe('duplicate');
      inbox.append(onboardingFact('health', 'chunk-2', 4, { event: 'chunk', count: 300 }));
      inbox.append(onboardingFact('health', 'apple', 5, { event: 'finished', outcome: 'done' }));
      inbox.append(onboardingFact('contacts', 'phone', 6, { event: 'finished', outcome: 'skipped' }));
      const progress = Object.fromEntries(onboardingProgress(inbox).map(p => [p.source, p]));
      expect(progress.health).toEqual({ source: 'health', state: 'done', events: 2, items: 800 });
      expect(progress.setup).toMatchObject({ state: 'reading', events: 1 });
      expect(progress.contacts).toMatchObject({ state: 'skipped' });
      expect(progress.mail).toMatchObject({ state: 'pending', events: 0, items: 0 });
      expect(JSON.stringify(progress)).not.toContain('sleep earlier');
      const port = loopInboxPort(inbox);
      const first = port.since(null, 2);
      expect(first.facts.map(f => f.summary)).toEqual(['Onboarding setup: answer — Wants to sleep earlier', 'Onboarding health: chunk, 500 items']);
      expect(port.since(first.next, 10).facts.map(f => f.id)).toEqual(['3', '4', '5']);
      expect(() => port.since('x', 1)).toThrow(RangeError);
    });
  });

  it('reports the health history upload per kind of reading, summed across sources, and only health names a kind', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-onboarding-kinds'));
    await runInDurableObject(stub, async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(onboardingFact('health', 'history:apple:steps_window', 1, { event: 'chunk', signal: 'steps_window', count: 900 }));
      inbox.append(onboardingFact('health', 'history:samsung:steps_window', 2, { event: 'chunk', signal: 'steps_window', count: 100 }));
      inbox.append(onboardingFact('health', 'history:apple:resting_heart_rate', 3, { event: 'chunk', signal: 'resting_heart_rate', count: 50 }));
      const health = onboardingProgress(inbox).find(p => p.source === 'health')!;
      expect(health).toEqual({ source: 'health', state: 'reading', events: 3, items: 1050,
        kinds: [{ kind: 'resting_heart_rate', state: 'done', items: 50 }, { kind: 'steps_window', state: 'done', items: 1000 }] });
      expect(onboardingProgress(inbox).find(p => p.source === 'mail')).not.toHaveProperty('kinds');
    });
    expect(inboxFactInputSchema.safeParse({ dedupe_key: 'onboarding:mail:x', occurred_at: 1, body: { kind: 'onboarding', source: 'mail', event: 'page', signal: 'steps_window' } }).success).toBe(false);
  });

  it('refuses a health onboarding note and a finished fact without an outcome', () => {
    const base = { dedupe_key: 'onboarding:health:c', occurred_at: 1 };
    expect(inboxFactInputSchema.safeParse({ ...base, body: { kind: 'onboarding', source: 'health', event: 'chunk', note: 'HRV 42' } }).success).toBe(false);
    expect(inboxFactInputSchema.safeParse({ ...base, body: { kind: 'onboarding', source: 'mail', event: 'finished' } }).success).toBe(false);
    expect(inboxFactInputSchema.safeParse({ ...base, body: { kind: 'onboarding', source: 'mail', event: 'page', outcome: 'done' } }).success).toBe(false);
  });
});
