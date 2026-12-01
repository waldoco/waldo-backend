import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { FIRST_RUN_ID, onboardingArrived } from '../src/onboarding/core-set';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';

describe('onboarding starts the first loop run', () => {
  it('starts the first run on the first arrival with nothing answered, once, and later batches extend it through the merge window', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('onboarding-1')), async (_i, state) => {
      ensureSchema(state.storage);
      let now = 1_000_000;
      const book = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => now }), () => now);
      expect(await onboardingArrived(book, now)).toBe('first_run');
      expect(book.get(FIRST_RUN_ID)).toMatchObject({ status: 'armed', due_at: now });
      expect(await onboardingArrived(book, now)).toBe('woke');
      expect(book.upcoming().filter(job => job.id === FIRST_RUN_ID)).toHaveLength(1);
      // Health history, then mail, land later: each wakes a run that extends the same map, a burst making one wake.
      book.complete(FIRST_RUN_ID);
      now += 60_000;
      expect(await onboardingArrived(book, now)).toBe('woke');
      const health = book.upcoming().filter(job => job.kind === 'facts');
      now += 1_000;
      expect(await onboardingArrived(book, now)).toBe('woke');
      expect(book.upcoming().filter(job => job.kind === 'facts').map(job => job.id)).toEqual(health.map(job => job.id));
    });
  });
});
