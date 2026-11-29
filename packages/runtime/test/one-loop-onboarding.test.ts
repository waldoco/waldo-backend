import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { CORE_SETUP_REFS, FIRST_RUN_ID, onboardingArrived } from '../src/onboarding/core-set';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';

const answer = (ref: string) => ({ source_ref: ref, status: 'active' });
const core = Object.values(CORE_SETUP_REFS).map(answer);

describe('onboarding starts the first loop run', () => {
  it('waits until the core set and the goal are in, starts the first run once, and later batches extend it through the merge window', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('onboarding-1')), async (_i, state) => {
      ensureSchema(state.storage);
      let now = 1_000_000;
      const book = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => now }), () => now);
      expect(await onboardingArrived(book, core.slice(0, 3), 'Run a half marathon by 1 March', now)).toBe('waiting');
      expect(await onboardingArrived(book, core, null, now)).toBe('waiting');
      expect(await onboardingArrived(book, core, 'Run a half marathon by 1 March', now)).toBe('first_run');
      expect(book.get(FIRST_RUN_ID)).toMatchObject({ status: 'armed', due_at: now });
      // Health history, then mail, land later: each wakes a run that extends the same map, a burst making one wake.
      book.complete(FIRST_RUN_ID);
      now += 60_000;
      expect(await onboardingArrived(book, core, 'Run a half marathon by 1 March', now)).toBe('woke');
      const health = book.upcoming().filter(job => job.kind === 'facts');
      now += 1_000;
      expect(await onboardingArrived(book, core, 'Run a half marathon by 1 March', now)).toBe('woke');
      expect(book.upcoming().filter(job => job.kind === 'facts').map(job => job.id)).toEqual(health.map(job => job.id));
    });
  });
  it('a health pick under its health ref counts for the training item', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('onboarding-2')), async (_i, state) => {
      ensureSchema(state.storage);
      const book = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      const answers = [answer(CORE_SETUP_REFS.help), answer(CORE_SETUP_REFS.rhythm), answer(CORE_SETUP_REFS.breaks), answer(`${CORE_SETUP_REFS.training}, health`)];
      expect(await onboardingArrived(book, answers, 'Sleep 8 hours by March', Date.now())).toBe('first_run');
    });
  });
});
