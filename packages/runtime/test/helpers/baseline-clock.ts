import { vi } from 'vitest';
import { Scheduler } from '../../src/scheduler/multiplexer';
import { productionDeps } from '../../src/seams/deps';
import { loopJobs, seedBaseline } from '../../src/tasks/loop-jobs';
import { ensureSchema } from '../../src/tracer/schema';

// Every owner alarm seeds the day's Brief, Check-in and Close, and a slot passed less than an hour ago runs at once
// (tasks/loop-jobs.ts SEED_GRACE_MS). A test that drives the alarm on the real clock would get a baseline run only when
// it happens to run 07:30-08:30, 13:00-14:00 or 21:00-22:00 in the owner's zone.

// Starts Date at 05:00 UTC today, clear of every slot in the zones the tests use.
export const pinOutsideBaselines = (): void => {
  const at = new Date();
  at.setUTCHours(5, 0, 0, 0);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
};

// For a test that needs the real clock: today's and tomorrow's baseline rows, seeded and skipped before the alarm runs.
// Seeding keeps a skipped slot skipped, so no baseline run joins the test's.
export const skipBaselines = async (state: DurableObjectState, zone = 'UTC'): Promise<void> => {
  ensureSchema(state.storage);
  const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
  await seedBaseline(jobs, Date.now(), zone);
  for (const id of jobs.armedWith('baseline:')) await jobs.skip(id, 'not under test', 'model');
};
