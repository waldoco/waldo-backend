import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { episodeIndex, NIGHTLY_THROUGH_KEY, OWNER_SAID } from '../src/channels/episodes';
import { claimStore } from '../src/memory/claims';
import { MEMORY_PASS_CHUNK_ATTEMPTS, MEMORY_PASS_CHUNKS_PER_NIGHT, MEMORY_PASS_PROPOSAL, memoryPassApplier, startMemoryPass } from '../src/memory/memory-pass';
import { memoryBriefFor } from '../src/memory/worker-brief';
import { jobBook } from '../src/tasks/jobs';
import { jobTools, MEMORY_PASS_ORIGIN, WEEKLY_REVIEW_READER } from '../src/tasks/profiles';

const NOW = Date.parse('2026-11-30T03:00:00Z');
const HOUR = 3_600_000;
const AT = '2026-11-20T09:00:00.000Z';
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`memory-pass-worker-${sequence++}`)), async (_i, state) => work(state));
const ops = (over: Record<string, unknown> = {}) => ({ add: [], corrections: [], retire: [], merge: [], rewrite: [], seen: [], confirm: [], dismiss: [], forget_claims: [], forget_nodes: [], forget_topic: null, pin: [], unpin: [], areas: [], confidence: [], ...over });
const added = (text: string, evidence: string, source: 'stated' | 'inferred' = 'stated') => ({ kind: 'fact', text, source, evidence, touches_forgotten: false, aliases: [], aliases_touch_forgotten: false, area: 'home', evidence_refs: [] });
const done = (args: unknown): TaskResult => ({ status: 'done', summary: 'Read the day.', findings: [], proposals: [{ tool: MEMORY_PASS_PROPOSAL, args }], left: [] }) as unknown as TaskResult;
const io = { trace: 't', current: async () => undefined, settle: () => undefined };

const setup = (state: DurableObjectState, heldWords: string[] = []) => {
  const sql = state.storage.sql, kv = state.storage.kv;
  const claims = claimStore(sql, work => state.storage.transactionSync(work));
  const episodes = episodeIndex(sql);
  let n = 0;
  const book = jobBook(sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const held = () => (text: string) => heldWords.some(word => text.includes(word));
  const logs: { detail: string; refused: readonly number[] }[] = [];
  const after: boolean[] = [];
  const applier = memoryPassApplier({ claims, kv, episodes, held, now: () => NOW, transaction: work => state.storage.transactionSync(work), health: () => true, validity: false,
    after: more => { after.push(more); }, log: (detail, refused) => { logs.push({ detail, refused }); } });
  const start = (night = '2026-11-30') => startMemoryPass({ book, kv, episodes, now: NOW, night, surface: 'app', held: [], validity: false });
  const view = { episodes, held, timezone: 'UTC', visible: () => claims, health: true };
  return { claims, episodes, book, kv, applier, start, view, logs, after };
};

describe('the nightly memory pass is a worker\'s job', () => {
  it('names the day\'s turns by row and keeps their words out of the job; the worker reads them at each attempt, minus held topics', async () => {
    await inDo(async state => {
      const { episodes, book, start, view, claims } = setup(state, ['Juniper']);
      expect(start()).toEqual({ code: 'quiet' });
      episodes.add('app-1', OWNER_SAID, 'I moved to Lisbon last week', NOW - 3 * HOUR);
      episodes.add('app-1-reply', 'waldo', 'Noted: Lisbon.', NOW - 3 * HOUR + 1);
      episodes.add('app-2', OWNER_SAID, 'Do not mention Juniper again', NOW - 2 * HOUR);
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      expect(row.origin).toBe(MEMORY_PASS_ORIGIN);
      expect(jobTools(row)).toEqual(WEEKLY_REVIEW_READER);
      expect(row.brief_json).not.toContain('Lisbon');
      const brief = memoryBriefFor({ claims: () => claims.claims(), visible: () => claims, memoryPass: view }, '', row);
      expect(brief).toContain('I moved to Lisbon last week');
      expect(brief).not.toContain('Juniper');
    });
  });

  it('applies the worker\'s operations once, grounds the owner\'s words from the turns themselves, and moves the mark past them', async () => {
    await inDo(async state => {
      const { episodes, book, kv, applier, start, claims, after } = setup(state);
      episodes.add('app-1', OWNER_SAID, 'I moved to Lisbon last week', NOW - 3 * HOUR);
      episodes.add('app-1-reply', 'waldo', 'Noted: Lisbon.', NOW - 3 * HOUR + 1);
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      // The worker claims an owner's word the turns never held: it is not written as the owner's.
      const result = done(ops({ add: [added('Lives in Lisbon', 'I moved to Lisbon last week'), added('Hates mornings', 'I hate mornings')] }));
      await applier.apply(row, result, io);
      expect(claims.claims().find(claim => claim.text === 'Lives in Lisbon')).toMatchObject({ origin: 'owner' });
      expect(claims.claims().find(claim => claim.text === 'Hates mornings')?.origin ?? null).not.toBe('owner');
      expect(kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 3 * HOUR + 1);
      const count = claims.claims().length;
      await applier.apply(row, result, io);
      expect(claims.claims()).toHaveLength(count);
      expect(after).toEqual([false, false]);
      expect(start()).toEqual({ code: 'quiet' });
    });
  });

  it('the fence holds: an owner entry is not corrected or dismissed, and a worker never forgets', async () => {
    await inDo(async state => {
      const { episodes, book, applier, start, claims, logs } = setup(state);
      claims.add({ kind: 'fact', text: 'Lives in Pune', source: 'stated', evidence: 'owner said so', origin: 'owner' }, AT);
      claims.add({ kind: 'fact', text: 'Likes tea', source: 'inferred', evidence: 'chat' }, AT);
      const owned = claims.claims().find(claim => claim.text === 'Lives in Pune')!, tea = claims.claims().find(claim => claim.text === 'Likes tea')!;
      episodes.add('app-1', OWNER_SAID, 'Busy day', NOW - HOUR);
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      await applier.apply(book.get(made.job.id)!, done(ops({ corrections: [{ old_id: owned.id, kind: 'fact', text: 'Lives in Goa', evidence: 'Busy day' }], dismiss: [owned.id], forget_claims: [tea.id] })), io);
      expect(claims.claims().map(claim => claim.text).sort()).toEqual(['Likes tea', 'Lives in Pune']);
      expect(logs[0]!.refused).toEqual([owned.id, owned.id]);
    });
  });

  it('a turn a forget still holds stops the mark before it, and the rest of the backlog asks for the next chunk', async () => {
    await inDo(async state => {
      const { episodes, book, kv, applier, start, after } = setup(state, ['Juniper']);
      episodes.add('app-1', OWNER_SAID, 'Booked the dentist', NOW - 5 * HOUR);
      episodes.add('app-2', OWNER_SAID, 'Juniper called', NOW - 4 * HOUR);
      episodes.add('app-3', OWNER_SAID, 'Ran 5k', NOW - 3 * HOUR);
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      await applier.apply(book.get(made.job.id)!, done(ops()), io);
      expect(kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 5 * HOUR);
      expect(after).toEqual([true]);
    });
  });

  it('a chunk no worker can digest is retried a bounded number of times, then skipped past; a night starts a bounded number of jobs', async () => {
    await inDo(async state => {
      const { episodes, book, kv, start } = setup(state);
      episodes.add('app-1', OWNER_SAID, 'A turn the worker always fails on', NOW - 5 * HOUR);
      episodes.add('app-2', OWNER_SAID, 'The next day', NOW - 2 * HOUR);
      // Each night one job for the chunk; it ends without an apply (deadline, failure), so the mark stays.
      const nights = ['2026-11-27', '2026-11-28', '2026-11-29'];
      expect(nights.length).toBe(MEMORY_PASS_CHUNK_ATTEMPTS);
      const jobs = nights.map(night => { const made = start(night); if (made.code !== 'enqueued') throw new Error(made.code); book.cancel(made.job.id, 'owner'); return made.job.id; });
      expect(new Set(jobs).size).toBe(MEMORY_PASS_CHUNK_ATTEMPTS);
      expect(start('2026-11-30')).toEqual({ code: 'skipped', turns: 2 });
      expect(kv.get(NIGHTLY_THROUGH_KEY)).toBe(NOW - 2 * HOUR);
      expect(start('2026-11-30')).toEqual({ code: 'quiet' });
      // A night's jobs are capped whatever happens to them.
      for (let i = 0; i < MEMORY_PASS_CHUNKS_PER_NIGHT + 1; i += 1) episodes.add(`app-${10 + i}`, OWNER_SAID, `Later turn ${i}`, NOW - HOUR + i);
      const codes: string[] = [];
      for (let i = 0; i < MEMORY_PASS_CHUNKS_PER_NIGHT + 1; i += 1) { const made = start('2026-12-01'); codes.push(made.code); if (made.code === 'enqueued') book.cancel(made.job.id, 'owner'); }
      expect(codes).toEqual([...Array(MEMORY_PASS_CHUNKS_PER_NIGHT).fill('enqueued'), 'night_capped']);
    });
  });

});
