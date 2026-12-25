import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { episodeIndex, OWNER_SAID } from '../src/channels/episodes';
import { claimStore } from '../src/memory/claims';
import { memoryFiles } from '../src/memory/memory-files';
import { addOpenQuestions, OPEN_QUESTIONS_FILE } from '../src/memory/memory-files-context';
import { MEMORY_PASS_PROPOSAL, OPEN_QUESTION_PROPOSAL, startMemoryPass } from '../src/memory/memory-pass';
import { nightUpkeep, type NightUpkeepDeps } from '../src/memory/night-upkeep';
import { startWeeklyReview, weeklyReviewApplier } from '../src/memory/weekly-review';
import { ownerSkills } from '../src/skills/owner-skills';
import { jobBook } from '../src/tasks/jobs';

// The nightly memory pass and the weekly review propose what Waldo could learn by asking the owner; the brain keeps each
// question in the open-questions file through the appliers the owner object wires (night-upkeep), the forget fence first.
// Synthetic owner text.
const NOW = Date.parse('2026-11-30T03:00:00Z');
const HOUR = 3_600_000;
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`open-questions-${sequence++}`)), async (_i, state) => work(state));
const ask = (question: string, why: string) => ({ tool: OPEN_QUESTION_PROPOSAL, args: { question, why } });
const result = (proposals: readonly unknown[]): TaskResult => ({ status: 'done', summary: 'Read.', findings: [], proposals, left: [] }) as unknown as TaskResult;
const io = { trace: 't', current: async () => undefined, settle: () => undefined };

const setup = (state: DurableObjectState) => {
  const sql = state.storage.sql, kv = state.storage.kv;
  const store = claimStore(sql, work => state.storage.transactionSync(work));
  // A forget of 'Juniper' is still being carried out.
  const memory = { ...store, pendingTopics: () => ['Juniper'] };
  const files = memoryFiles(sql), episodes = episodeIndex(sql);
  let n = 0;
  const book = jobBook(sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const upkeep = nightUpkeep({ book: () => book, kv, transaction: work => state.storage.transactionSync(work), memory, episodes, inbox: {} as never, now: () => NOW, zone: () => 'UTC',
    health: () => true, setup: () => undefined, told: () => [], acts: () => [], unseen: () => new Set<string>(), wake: async () => {}, log: () => {}, flags: { validity: false, sources: false, people: false },
    openQuestions: (questions, outside) => { addOpenQuestions(files, questions, outside, 2_000, 'a review proposed it', NOW); } } satisfies NightUpkeepDeps);
  const lines = () => files.read(OPEN_QUESTIONS_FILE).lines.map(line => ({ text: line.text, outside: line.outside }));
  return { book, kv, episodes, upkeep, lines, memory };
};

describe('open questions from the reviews', () => {
  it('the nightly pass keeps its questions as Waldo\'s lines, even when its claim operations do not come back, and drops one that carries a held topic', async () => {
    await inDo(async state => {
      const { book, kv, episodes, upkeep, lines } = setup(state);
      episodes.add('app-1', OWNER_SAID, 'Coffee at 4 again, long day.', NOW - 3 * HOUR);
      const made = startMemoryPass({ book, kv, episodes, now: NOW, night: '2026-11-30', surface: 'app', held: [], validity: false });
      if (made.code !== 'enqueued') throw new Error(made.code);
      await upkeep.appliers.memory_pass.apply(book.get(made.job.id)!, result([
        { tool: MEMORY_PASS_PROPOSAL, args: { not: 'claim operations' } },
        ask('Does coffee after 2 keep you up?', 'two late nights followed afternoon coffee'),
        ask('Should I bring up Juniper?', 'the name came up twice'),
      ]), io);
      expect(lines()).toEqual([{ text: 'Does coffee after 2 keep you up? (why: two late nights followed afternoon coffee)', outside: false }]);
    });
  });

  it('the weekly review keeps its questions marked outside, since it reads other people\'s mail', async () => {
    await inDo(async state => {
      const { book, upkeep, lines, memory } = setup(state);
      const applier = weeklyReviewApplier({ claims: memory, skills: ownerSkills(state.storage.sql, () => NOW), now: () => NOW, transaction: work => state.storage.transactionSync(work),
        rejected: () => {}, ...(upkeep.openQuestions ? { openQuestions: upkeep.openQuestions } : {}) });
      const made = startWeeklyReview({ book, now: NOW, surface: 'app', held: [], told: [], acts: [] });
      if (made.code !== 'enqueued') throw new Error(made.code);
      await applier.apply(book.get(made.job.id)!, result([ask('Is Sunday your rest day?', 'no workouts on three Sundays')]), io);
      expect(lines()).toEqual([{ text: 'Is Sunday your rest day? (why: no workouts on three Sundays)', outside: true }]);
    });
  });
});
