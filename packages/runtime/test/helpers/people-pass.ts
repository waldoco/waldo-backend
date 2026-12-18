import { PEOPLE_PASS_ID } from '../../src/memory/owner-note';
import type { LoopJobs } from '../../src/tasks/loop-jobs';

// A test about other timers starts with the one-time people pass already settled, so seeding arms nothing of its own.
export const peoplePassSettled = async (jobs: LoopJobs): Promise<void> => {
  await jobs.arm({ id: PEOPLE_PASS_ID, kind: 'follow_up', due_at: Date.now() + 86_400_000, note: 'settled before the test', set_by: 'baseline' });
  await jobs.skip(PEOPLE_PASS_ID, 'settled before the test', 'baseline');
};
