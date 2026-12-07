import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore, type Claim } from '../src/memory/claims';
import { startWeeklyReview, WEEKLY_REVIEW_PROPOSAL, weeklyReviewApplier, type WeeklyReviewRejection } from '../src/memory/weekly-review';
import { toldToday } from '../src/output/told-today';
import { ownerSkills } from '../src/skills/owner-skills';
import type { TaskResult } from '@waldo/contracts';
import { jobBook, taskBrief, type JobRow } from '../src/tasks/jobs';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';
import { loopJobs } from '../src/tasks/loop-jobs';
import { runLoopTimer, seedLoop, type OneLoopDeps } from '../src/tasks/one-loop';
import { holdsPrivateAndEgress, jobTools, WEEKLY_REVIEW_READER } from '../src/tasks/profiles';

const NOW = Date.parse('2026-11-30T09:00:00Z');
const BEFORE = '2026-11-20T09:00:00.000Z', AFTER = '2026-11-30T10:00:00.000Z';
const DAY = 24 * 60 * 60_000;
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`weekly-review-${sequence++}`)), async (_i, state) => work(state));
const propose = (args: Record<string, unknown>) => ({ tool: WEEKLY_REVIEW_PROPOSAL, args: { confidence: 'medium', confidence_reason: 'The week bore it out.', evidence: [{ ref: 'told:m1', label: 'Thumbs up on the Brief' }], ...args } });
const result = (proposals: ReturnType<typeof propose>[]): TaskResult => ({ status: 'done', summary: 'Reviewed.', findings: [], proposals, left: [] }) as unknown as TaskResult;

const setup = (state: DurableObjectState) => {
  const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
  const skills = ownerSkills(state.storage.sql, () => NOW);
  let n = 0;
  const book = jobBook(state.storage.sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const rejected: WeeklyReviewRejection[][] = [];
  const applier = weeklyReviewApplier({ claims, skills, now: () => NOW, transaction: work => state.storage.transactionSync(work), rejected: (_row, list) => { rejected.push([...list]); } });
  const made = startWeeklyReview({ book, now: NOW, surface: 'app', held: [], told: [] });
  if (made.code !== 'enqueued') throw new Error(made.code);
  const row = book.get(made.job.id)!;
  let settled = 0;
  const apply = (proposals: ReturnType<typeof propose>[]) => applier.apply(row, result(proposals), { trace: 't', current: async () => undefined, settle: () => { settled += 1; } });
  const find = (text: string) => [...claims.claims(), ...claims.claims('promoted')].find(claim => claim.text === text) as Claim;
  return { claims, skills, book, row, rejected, apply, find, settled: () => settled };
};

describe('the weekly review applies the worker\'s proposals', () => {
  it('applies each once: a second pass of the same result writes nothing new', async () => {
    await inDo(async state => {
      const { claims, skills, apply, find, settled } = setup(state);
      claims.add({ kind: 'routine', text: 'Runs in the mornings', source: 'inferred', evidence: 'calendar' }, BEFORE);
      claims.add({ kind: 'routine', text: 'Swims on Sundays', source: 'inferred', evidence: 'calendar' }, BEFORE);
      claims.add({ kind: 'event', text: 'Dentist visit', source: 'inferred', evidence: 'mail', on_date: '2026-12-02' }, BEFORE);
      claims.add({ kind: 'fact', text: 'Commutes by train', source: 'inferred', evidence: 'calendar' }, BEFORE);
      const [runs, swims, dentist, train] = ['Runs in the mornings', 'Swims on Sundays', 'Dentist visit', 'Commutes by train'].map(find) as [Claim, Claim, Claim, Claim];
      const proposals = [
        propose({ op: 'strengthen', id: runs.id, confidence: 'high' }),
        propose({ op: 'revise', id: swims.id, text: 'Swims on Saturdays' }),
        propose({ op: 'redate', id: dentist.id, on_date: '2026-12-04' }),
        propose({ op: 'retire', id: train.id }),
        propose({ op: 'preference', text: 'Likes the Brief short' }),
        propose({ op: 'skill_note', name: 'brief-style', summary: 'How the Brief should read', body: 'Three lines, the day\'s one decision first.' }),
      ];
      expect(await apply(proposals)).toBe('skipped');
      expect(find('Runs in the mornings')).toMatchObject({ confidence: 'high' });
      expect(find('Swims on Saturdays')).toMatchObject({ supersedes_id: swims.id, origin: 'weekly_review', confidence: 'medium' });
      expect(find('Dentist visit')).toMatchObject({ on_date: '2026-12-04', supersedes_id: dentist.id });
      expect(claims.claims().some(claim => claim.id === train.id)).toBe(false);
      expect(find('Likes the Brief short')).toMatchObject({ kind: 'preference', origin: 'weekly_review', confidence: 'medium' });
      expect(skills.load('brief-style')).toMatchObject({ set_by: 'waldo', version: 1 });
      const rows = () => state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM claims').one().n;
      const before = rows();
      await apply(proposals);
      expect(rows()).toBe(before);
      expect(skills.load('brief-style')).toMatchObject({ version: 1 });
      expect(settled()).toBe(2);
    });
  });

  it('never changes an owner entry: the proposal is refused and the refusal reaches the job\'s log', async () => {
    await inDo(async state => {
      const { claims, skills, apply, find, rejected, row } = setup(state);
      claims.add({ kind: 'fact', text: 'Lives in Pune', source: 'stated', evidence: 'owner said so', origin: 'owner' }, BEFORE);
      claims.add({ kind: 'routine', text: 'Reads before bed', source: 'inferred', evidence: 'chat' }, AFTER);
      const owned = find('Lives in Pune'), reads = find('Reads before bed');
      claims.setConfidence(reads.id, 'high', 'Said so twice this week.');
      skills.write('travel', 'How to book travel', 'Window seats, morning flights.', 'owner');
      await apply([
        propose({ op: 'revise', id: owned.id, text: 'Lives in Mumbai' }), propose({ op: 'retire', id: owned.id }),
        propose({ op: 'revise', id: reads.id, text: 'Reads in the mornings', confidence: 'low' }),
        propose({ op: 'skill_note', name: 'travel', summary: 'How to book travel', body: 'Aisle seats.' }),
      ]);
      expect(find('Lives in Pune')).toMatchObject({ id: owned.id, status: 'active' });
      expect(find('Lives in Mumbai')).toBeUndefined();
      expect(find('Reads before bed')).toMatchObject({ id: reads.id });
      // The owner's skill keeps its words; Waldo's note waits as a proposal they accept or drop.
      expect(skills.load('travel')).toMatchObject({ body: 'Window seats, morning flights.', proposal: 'Aisle seats.' });
      expect(rejected).toEqual([[
        { op: 'revise', id: owned.id, reason: 'owner_entry' }, { op: 'retire', id: owned.id, reason: 'owner_entry' },
        { op: 'revise', id: reads.id, reason: 'stronger_newer_evidence' },
      ]]);
      expect(taskBrief(row).started_at).toBe(NOW);
    });
  });

  it('a retired spot keeps its history, and a proposal that names a health reading is applied', async () => {
    await inDo(async state => {
      const { claims, apply, find } = setup(state);
      claims.add({ kind: 'event', text: 'Weekly climbing at the gym', source: 'inferred', evidence: 'calendar' }, BEFORE);
      const climbing = find('Weekly climbing at the gym');
      await apply([propose({ op: 'retire', id: climbing.id }), propose({ op: 'preference', text: 'Sleeps 6h 40m on weeknights and likes it' })]);
      const kept = claims.versions(climbing.id);
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ id: climbing.id, text: 'Weekly climbing at the gym' });
      expect(kept[0]!.retired_at).toBeTruthy();
      expect(find('Sleeps 6h 40m on weeknights and likes it')).toBeDefined();
    });
  });
});

describe('the weekly review writes what it connected across sources', () => {
  it('a connection becomes one pattern entry of Waldo\'s, with its evidence and confidence; the same connection again is already held', async () => {
    await inDo(async state => {
      const { apply, find, rejected } = setup(state);
      const text = 'Weeks with three or more late screen nights are the weeks the owner moves morning meetings';
      const connection = propose({ op: 'connect', text, confidence: 'low', confidence_reason: 'Two weeks of screen time beside the calendar.',
        evidence: [{ ref: 'screen_time:2026-11-24', label: 'Late phone use' }, { ref: 'calendar:standup', label: 'Moved stand-up' }] });
      await apply([connection]);
      expect(find(text)).toMatchObject({ kind: 'pattern', source: 'inferred', origin: 'weekly_review', confidence: 'low' });
      await apply([connection]);
      expect(rejected.at(-1)).toEqual([{ op: 'connect', id: null, reason: 'already_held' }]);
    });
  });

  it('a connection carrying a synced health reading is refused: readings stay in the health plane, never in memory', async () => {
    await inDo(async state => {
      const { apply, find, rejected } = setup(state);
      const text = 'Resting heart rate 71 bpm on the nights after late screens';
      await apply([propose({ op: 'connect', text })]);
      expect(find(text)).toBeUndefined();
      expect(rejected).toEqual([[{ op: 'connect', id: null, reason: 'health_reading' }]]);
    });
  });
});

describe('the weekly review job and its timer', () => {
  it('starts with what exists and the tool that reads each, and reads every source with no way out', async () => {
    await inDo(async state => {
      let n = 0;
      const book = jobBook(state.storage.sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
      const inventory = [{ what: 'screen time, where the owner shares it', count: null, read_with: 'get_screen_time' }, { what: 'reminders and routines', count: 3, read_with: 'list_reminders' }];
      const made = startWeeklyReview({ book, now: NOW, surface: 'app', held: [], told: [], inventory });
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id) as JobRow;
      const brief = taskBrief(row);
      expect(brief.goal).toContain('screen time, where the owner shares it');
      expect(brief.goal).toContain('get_screen_time');
      expect(brief.goal).toContain('(3)');
      const tools = jobTools(row);
      for (const read of ['read_memory', 'get_health', 'query_health', 'search_communication', 'query_calendar', 'query_phone_calendar', 'get_screen_time', 'get_device_context', 'device_day', 'person_view', 'list_loops', 'search_history'] as const) expect(tools).toContain(read);
      for (const act of ['send_message', 'remember', 'raise_approval', 'start_task', 'web_search', 'browse_page'] as const) expect(tools).not.toContain(act);
      expect(holdsPrivateAndEgress(tools)).toBe(false);
    });
  });


  it('reads the week of feedback as its data, on the review\'s own reader, at deep effort', async () => {
    await inDo(async state => {
      const told = toldToday(state.storage.sql);
      told.recordWaldo({ id: 'm1', at: NOW - 2 * DAY, surface: 'whatsapp', kind: 'said', text: 'Your Brief: one decision today.' });
      told.recordOwner({ id: 'r1', at: NOW - 2 * DAY + 60_000, surface: 'whatsapp', kind: 'reaction', text: '👍', refersTo: { toldId: 'm1' } });
      told.recordWaldo({ id: 'm0', at: NOW - 9 * DAY, surface: 'app', kind: 'said', text: 'Older than the week.' });
      told.recordWaldo({ id: 'd1', at: NOW - DAY, surface: null, kind: 'declined', text: 'move the gym block', reason: 'the owner placed it' });
      let n = 0;
      const book = jobBook(state.storage.sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
      const made = startWeeklyReview({ book, now: NOW, surface: 'app', held: [], told: told.since(NOW - 10 * DAY) });
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id) as JobRow;
      const brief = taskBrief(row);
      expect(brief).toMatchObject({ effort: 'deep', machine: { job: 'weekly_review', refs: ['told:m1', 'told:d1'] } });
      expect(brief.context).toContain('owner: reacted 👍');
      expect(brief.context).toContain('Waldo chose not to: move the gym block because the owner placed it');
      expect(brief.context).not.toContain('Older than the week');
      expect(jobTools(row)).toEqual(WEEKLY_REVIEW_READER);
      expect(startWeeklyReview({ book, now: NOW + DAY, surface: 'app', held: [], told: [] }).code).toBe('held_open_job');
    });
  });

  it('reads the whole week: every message, each line whole, however busy the week (no item or line cut)', async () => {
    await inDo(async state => {
      const told = toldToday(state.storage.sql);
      const long = `Your Brief: ${'a long line about the week '.repeat(40)}end of the Brief.`;
      for (let i = 0; i < 200; i += 1) told.recordWaldo({ id: `m${i}`, at: NOW - 6 * DAY + i * 60_000, surface: 'app', kind: 'said', text: i === 0 ? long : `Note ${i}` });
      let n = 0;
      const book = jobBook(state.storage.sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
      const made = startWeeklyReview({ book, now: NOW, surface: 'app', held: [], told: told.since(NOW - 7 * DAY) });
      if (made.code !== 'enqueued') throw new Error(made.code);
      const brief = taskBrief(book.get(made.job.id) as JobRow);
      expect(brief.machine?.refs).toHaveLength(200);
      expect(brief.context).toContain('end of the Brief.');
    });
  });

  it('applies every proposal the worker makes: spend bounds the review, not a count', async () => {
    await inDo(async state => {
      const { apply, claims } = setup(state);
      await apply(Array.from({ length: 45 }, (_, i) => propose({ op: 'preference', text: `Prefers option ${i}` })));
      expect(claims.claims().filter(claim => claim.text.startsWith('Prefers option'))).toHaveLength(45);
    });
  });

  it('is armed as a life_review timer the model can move; when due it starts the review and arms the next week', async () => {
    await inDo(async state => {
      let clock = NOW;
      ensureSchema(state.storage);
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => clock }), () => clock);
      const started: number[] = [];
      const seen: unknown[] = [];
      const lines = [{ what: 'open loops', count: null, read_with: 'list_loops' }];
      const deps = { jobs, now: () => clock, zone: () => 'UTC', inventory: async () => lines,
        lifeReview: async (which: string, inventory?: unknown) => { if (which === 'week') { started.push(clock); seen.push(inventory); } } } as unknown as OneLoopDeps;
      await seedLoop(deps);
      await seedLoop(deps);
      const reviews = () => jobs.upcoming(200).filter(job => job.id.startsWith('life_review:week:'));
      expect(reviews()).toHaveLength(1);
      const first = reviews()[0]!;
      expect(first.due_at).toBe(NOW + 7 * DAY);
      expect(await jobs.move(first.id, NOW + 8 * DAY, 'model')).toBe(true);
      expect(jobs.get(first.id)).toMatchObject({ due_at: NOW + 8 * DAY, set_by: 'model' });
      await seedLoop(deps);
      expect(reviews().map(job => job.id)).toEqual([first.id]);
      clock = NOW + 8 * DAY;
      expect(await runLoopTimer(deps, first.id)).toBeNull();
      expect(started).toEqual([NOW + 8 * DAY]);
      expect(seen).toEqual([lines]);
      expect(jobs.get(first.id)).toMatchObject({ status: 'done' });
      expect(reviews().map(job => job.due_at)).toEqual([NOW + 15 * DAY]);
      expect(await runLoopTimer(deps, first.id)).toBeNull();
      expect(started).toHaveLength(1);
    });
  });

  it('an inventory that cannot be built still starts the review, which finds its sources by tool', async () => {
    await inDo(async state => {
      ensureSchema(state.storage);
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => NOW }), () => NOW);
      const seen: unknown[] = [];
      const deps = { jobs, now: () => NOW, zone: () => 'UTC', inventory: async () => { throw new Error('accounts unreadable'); },
        lifeReview: async (which: string, inventory?: unknown) => { if (which === 'week') seen.push(inventory); } } as unknown as OneLoopDeps;
      await seedLoop(deps);
      const review = jobs.upcoming(200).find(job => job.id.startsWith('life_review:week:'))!;
      await runLoopTimer(deps, review.id);
      expect(seen).toEqual([undefined]);
    });
  });

  it('without a review on this deploy, nothing is armed', async () => {
    await inDo(async state => {
      ensureSchema(state.storage);
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => NOW }), () => NOW);
      await seedLoop({ jobs, now: () => NOW, zone: () => 'UTC' } as unknown as OneLoopDeps);
      expect(jobs.upcoming(200).filter(job => job.kind === 'life_review')).toEqual([]);
    });
  });
});
