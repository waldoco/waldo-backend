import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { loopBook } from '../src/channels/loops';
import { claimStore } from '../src/memory/claims';
import { SETUP_REF } from '../src/memory/node-sources';
import { memoryBriefFor } from '../src/memory/worker-brief';
import { APP_ONBOARDING_FOLLOW_UPS_WIRE_MAX_PER_ITEM_V1 } from '../../contracts/src/app/onboarding';
import { SETUP_FOLLOW_UP_PROPOSAL, setupFollowUps } from '../src/onboarding/follow-ups';
import { onboardingSummary, setupQuestionsLine, SETUP_SPEND_USD } from '../src/onboarding/summary';
import { jobBook } from '../src/tasks/jobs';
import { FACTS_MERGE_MS } from '../src/tasks/loop-jobs';
import { SETUP_FOLLOW_UPS_ORIGIN } from '../src/tasks/profiles';

// Waldo's onboarding follow-ups (owner ruling, 30 November). Synthetic answers; no real person's data.
const T0 = Date.parse('2026-11-30T09:00:00Z');
let sequence = 0;
const inDo = <T>(work: (state: DurableObjectState) => Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`onboarding-follow-ups-${sequence++}`)), async (_i, state) => work(state));
const follow = (item: string, text: string, basis = 'answers') => ({ tool: SETUP_FOLLOW_UP_PROPOSAL, why: 'narrows their answer', args: { item, text, basis } });
const result = (proposals: ReturnType<typeof follow>[]): TaskResult => ({ status: 'done', summary: 'Thought about it.', findings: [], proposals, left: [] }) as unknown as TaskResult;

const setup = (state: DurableObjectState) => {
  const sql = state.storage.sql, transaction = <T>(work: () => T) => state.storage.transactionSync(work);
  const clock = { at: T0 };
  let n = 0;
  const claims = claimStore(sql, transaction), loops = loopBook(sql, { newId: () => `loop${n++}`, now: () => clock.at });
  const book = jobBook(sql, { now: () => clock.at, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  let goal: string | null = null;
  const woke: number[] = [], logged: string[] = [];
  let readied = 0;
  const followUps = setupFollowUps({
    sql, book: () => book, claims, loops, goal: () => goal, healthMemory: () => false, now: () => clock.at, newId: () => `fu${n++}abcdefgh`, transaction,
    wake: async due => { woke.push(due); }, log: entry => { logged.push(entry.code); }, ready: () => { readied += 1; },
  });
  const ledger = () => onboardingSummary(sql, { now: () => clock.at, newId: () => `fu${n++}abcdefgh`, transaction, claims, loops });
  const answer = (ref: string, text: string) => claims.add({ kind: 'fact', text, source: 'stated', evidence: text, origin: 'owner', source_ref: `${SETUP_REF}${ref}` }, new Date(clock.at).toISOString());
  const setupJobs = () => sql.exec<{ id: string }>('SELECT id FROM task_jobs WHERE origin = ? ORDER BY created_at', SETUP_FOLLOW_UPS_ORIGIN).toArray().map(row => book.get(row.id)!);
  const apply = async (proposals: ReturnType<typeof follow>[]) => {
    const job = setupJobs()[0]!;
    await followUps.applier.apply(job, result(proposals), { trace: 't', current: async () => undefined, settle: () => {} });
  };
  return { sql, claims, loops, book, setupJobs, clock, followUps, ledger, answer, apply, woke, logged, setGoal: (text: string) => { goal = text; }, readied: () => readied };
};

describe('Waldo\'s onboarding follow-ups', () => {
  it('an answer starts one background refresh a merge window out; answers inside the window join it', async () => {
    await inDo(async state => {
      const { followUps, answer, setupJobs, woke, clock } = setup(state);
      expect((await followUps.start()).code).toBe('nothing_answered');
      answer('day', 'Mornings are for deep work.');
      const first = await followUps.start();
      expect(first).toMatchObject({ code: 'enqueued', job: { due_at: T0 + FACTS_MERGE_MS, origin: SETUP_FOLLOW_UPS_ORIGIN } });
      clock.at += 30_000;
      answer('slips', 'Replies slip when the day fills up.');
      expect((await followUps.start()).code).toBe('held_open_job');
      expect(setupJobs()).toHaveLength(1);
      expect(woke).toEqual([T0 + FACTS_MERGE_MS]);
    });
  });

  it('the worker reads the answers as they are when it runs, and only the items answered so far', async () => {
    await inDo(async state => {
      const { followUps, answer, setupJobs } = setup(state);
      answer('day', 'Mornings are for deep work.');
      await followUps.start();
      answer('slips', 'Replies slip when the day fills up.');
      const row = setupJobs()[0]!;
      const brief = memoryBriefFor({ claims: () => [], visible: () => { throw new Error('not read'); }, setupFollowUps: followUps.brief }, 'task', row);
      expect(brief).toContain('Mornings are for deep work.');
      expect(brief).toContain('Replies slip when the day fills up.');
      expect(brief).toContain('- rhythm: answered; 0 follow-ups so far');
      expect(brief).not.toMatch(/follow-ups? left/);
      expect(brief).toContain('- goal: not answered yet: propose nothing for it');
    });
  });

  it('a follow-up the worker proposes lands in the ledger once, for an answered item only', async () => {
    await inDo(async state => {
      const { followUps, answer, apply, ledger, readied } = setup(state);
      answer('day', 'Mornings are for deep work.');
      await followUps.start();
      await apply([]);
      expect(readied()).toBe(0);
      await apply([follow('rhythm', 'Deep work in the mornings — do meetings ever land there?'), follow('goal', 'What are you working toward?')]);
      // An open app is asked to re-read once something landed.
      expect(readied()).toBe(1);
      expect(ledger().pending()).toEqual([{ id: expect.stringMatching(/^oq_[a-z0-9]{8,32}$/), item: 'rhythm', text: 'Deep work in the mornings — do meetings ever land there?', basis: 'answers', written_at: T0 }]);
    });
  });

  it('an item takes as many follow-ups as the model judges it needs; only the wire bound holds', async () => {
    await inDo(async state => {
      const { followUps, answer, apply, ledger, clock } = setup(state);
      answer('day', 'Mornings are for deep work.');
      await followUps.start();
      await apply([follow('rhythm', 'Do meetings ever land in your mornings?')]);
      const [first] = ledger().pending();
      state.storage.transactionSync(() => ledger().answer(first!.id, 'Mondays, sometimes.'));
      clock.at += 1_000;
      await apply([follow('rhythm', 'Is Monday the one day you would move them?'), follow('rhythm', 'Do afternoons work for calls?')]);
      await apply([follow('rhythm', 'And evenings?')]);
      expect(ledger().asked('rhythm')).toBe(4);
      expect(ledger().pending().map(each => each.text)).toEqual(['Is Monday the one day you would move them?', 'Do afternoons work for calls?', 'And evenings?']);
      await apply(Array.from({ length: APP_ONBOARDING_FOLLOW_UPS_WIRE_MAX_PER_ITEM_V1 }, (_, n) => follow('rhythm', `Synthetic follow-up ${n}?`)));
      expect(ledger().asked('rhythm')).toBe(APP_ONBOARDING_FOLLOW_UPS_WIRE_MAX_PER_ITEM_V1);
    });
  });

  it('a follow-up drawn from mail never carries a number about the body; one that does is dropped whole', async () => {
    await inDo(async state => {
      const { followUps, answer, apply, ledger } = setup(state);
      answer('slips', 'Replies slip when the day fills up.');
      await followUps.start();
      await apply([
        follow('breaks', 'Your Oura mail says your resting heart rate sits at 52 bpm — do late calls change that?', 'mail'),
        follow('breaks', 'Your inbox shows the most mail on Mondays — is that when replies slip?', 'mail'),
      ]);
      expect(ledger().pending()).toEqual([expect.objectContaining({ item: 'breaks', basis: 'mail', text: 'Your inbox shows the most mail on Mondays — is that when replies slip?' })]);
      expect(ledger().pending().some(each => /\d/.test(each.text))).toBe(false);
    });
  });

  it('answers that landed while the worker ran get one more look after it applies', async () => {
    await inDo(async state => {
      const { followUps, answer, apply, book, setupJobs, logged } = setup(state);
      answer('day', 'Mornings are for deep work.');
      await followUps.start();
      answer('slips', 'Replies slip when the day fills up.');
      const [job] = setupJobs();
      book.cancel(job!.id, 'owner');
      await apply([]);
      expect(setupJobs()).toHaveLength(2);
      expect(logged).toContain('applied');
    });
  });

  it('stops starting refreshes once setup\'s measured spend reaches its budget', async () => {
    await inDo(async state => {
      const { followUps, answer, book, sql } = setup(state);
      answer('day', 'Mornings are for deep work.');
      const made = await followUps.start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      book.cancel(made.job.id, 'owner');
      sql.exec('UPDATE task_jobs SET cost_usd = ? WHERE id = ?', SETUP_SPEND_USD, made.job.id);
      expect((await followUps.start()).code).toBe('over_budget');
    });
  });

  it('the way-out leaves every open question for later as an open loop; a later follow-up goes there at once; the loop run\'s inventory lists them', async () => {
    await inDo(async state => {
      const { followUps, answer, apply, ledger, loops, sql } = setup(state);
      answer('day', 'Mornings are for deep work.');
      await followUps.start();
      await apply([follow('rhythm', 'Do meetings ever land in your mornings?')]);
      state.storage.transactionSync(() => ledger().write(JSON.stringify({ summary: 'You keep mornings for deep work.', questions: [{ text: 'Who do you plan your week with?' }] })));
      expect(state.storage.transactionSync(() => ledger().close())).toBe(2);
      expect(ledger().pending()).toEqual([]);
      expect(ledger().view().questions.map(question => question.state)).toEqual(['deferred']);
      expect(loops.list().map(loop => loop.title)).toEqual([expect.stringContaining('Who do you plan your week with?'), expect.stringContaining('Do meetings ever land in your mornings?')]);
      expect(state.storage.transactionSync(() => ledger().close())).toBe(0);
      await apply([follow('rhythm', 'Would you move a meeting for a long focus block?')]);
      expect(ledger().pending()).toEqual([]);
      expect(loops.list()).toHaveLength(3);
      const open = () => new Set(loops.list().filter(loop => loop.status === 'open').map(loop => loop.id));
      expect(setupQuestionsLine(sql, open())).toEqual({ what: expect.stringContaining('questions from setup'), count: 3, read_with: 'read_notes' });
      loops.close(loops.list()[0]!.id, 'done');
      expect(setupQuestionsLine(sql, open())).toMatchObject({ count: 2 });
      // Once setup is closed no refresh starts.
      expect((await followUps.start()).code).toBe('closed');
    });
  });
});
