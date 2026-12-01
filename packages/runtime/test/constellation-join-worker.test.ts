import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { claimStore } from '../src/memory/claims';
import { constellationJoinApplier, JOIN_PROPOSAL, joinDigest, startConstellationJoin } from '../src/memory/constellation-join';
import { armMemoryReview, reviewOf } from '../src/memory/review-timers';
import { memoryBriefFor } from '../src/memory/worker-brief';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { jobBook, taskBrief } from '../src/tasks/jobs';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { runLoopTimer, seedLoop, type OneLoopDeps } from '../src/tasks/one-loop';
import { CONSTELLATION_JOIN_ORIGIN, jobTools, MEMORY_READER } from '../src/tasks/profiles';
import { ensureSchema } from '../src/tracer/schema';

const NOW = Date.parse('2026-11-30T09:00:00Z');
const AT = '2026-11-28T09:00:00.000Z';
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`constellation-join-worker-${sequence++}`)), async (_i, state) => work(state));
const plan = (spots: readonly number[], extra: Record<string, unknown> = {}) => ({ tool: JOIN_PROPOSAL, args: { constellations: [{ id: null, replaces: [], area: 'work', label: 'Late calls, slow mornings', summary: 'Your late calls tend to come before slow mornings.', strength: 0.7, spots, ...extra }], links: [], promoted: [] } });
const done = (proposals: unknown[]): TaskResult => ({ status: 'done', summary: 'Joined.', findings: [], proposals, left: [] }) as unknown as TaskResult;

const setup = (state: DurableObjectState) => {
  const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
  let n = 0;
  const book = jobBook(state.storage.sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  let digest: string | null = null;
  const logged: string[] = [];
  const applier = constellationJoinApplier({ visible: () => claims, now: () => NOW, transaction: work => state.storage.transactionSync(work), joined: next => { digest = next; }, log: detail => { logged.push(detail); } });
  const spot = (text: string, ref: string) => { claims.add({ kind: 'observation', text, source: 'inferred', evidence: 'calendar', origin: 'agent', source_ref: ref }, AT); return claims.claims().find(claim => claim.text === text)!.id; };
  return { claims, book, applier, spot, digest: () => digest, logged };
};
const io = { trace: 't', current: async () => undefined, settle: () => undefined };

describe('the join is a worker\'s judgment, applied once behind the store\'s fences', () => {
  it('starts a job only when the map would read differently, and keeps the spots out of the stored brief', async () => {
    await inDo(async state => {
      const { claims, book, spot } = setup(state);
      expect(await startConstellationJoin({ book, now: NOW, surface: 'app', held: [], visible: claims, last: null })).toEqual({ code: 'no_spots' });
      spot('Call with the Tokyo team at 23:00', 'calendar:evt-1');
      const made = await startConstellationJoin({ book, now: NOW, surface: 'app', held: [], visible: claims, last: null });
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      expect(row.origin).toBe(CONSTELLATION_JOIN_ORIGIN);
      expect(jobTools(row)).toEqual(MEMORY_READER);
      expect(taskBrief(row).effort).toBe('deep');
      expect(row.brief_json).not.toContain('Tokyo');
      expect(memoryBriefFor({ claims: () => claims.claims(), visible: () => claims }, '', row)).toContain('Call with the Tokyo team at 23:00');
      expect(memoryBriefFor({ claims: () => claims.claims(), visible: () => claims }, '', { origin: 'tg-1', brief_json: '{}' })).toContain('What Waldo knows about the owner: 1 entries');
      expect(await startConstellationJoin({ book, now: NOW, surface: 'app', held: [], visible: claims, last: await joinDigest(claims) })).toEqual({ code: 'unchanged' });
    });
  });

  it('applies the worker\'s constellation once; a second pass of the same result changes nothing, and the digest is kept', async () => {
    await inDo(async state => {
      const { claims, applier, spot, digest, logged } = setup(state);
      const a = spot('Call with the Tokyo team at 23:00', 'calendar:evt-1'), b = spot('Slow start after the late call', 'chat:m-1');
      await applier.apply(null as never, done([plan([a, b])]), io);
      expect(claims.nodes()).toMatchObject([{ label: 'Late calls, slow mornings', status: 'active' }]);
      expect(digest()).toBe(await joinDigest(claims));
      const node = claims.nodes()[0]!;
      await applier.apply(null as never, done([plan([a, b], { id: node.id })]), io);
      expect(claims.nodes()).toHaveLength(1);
      expect(claims.nodes()[0]).toMatchObject({ id: node.id, label: node.label, strength: node.strength });
      expect(logged[0]).toMatch(/^nodes1/);
    });
  });

  it('the fences hold: one spot is not a pattern, an unknown spot is refused, a reading about the body stands with its number, and no plan writes nothing', async () => {
    await inDo(async state => {
      const { claims, applier, spot, logged } = setup(state);
      const a = spot('Call with the Tokyo team at 23:00', 'calendar:evt-1'), b = spot('Slow start after the late call', 'chat:m-1');
      await applier.apply(null as never, done([plan([a])]), io);
      await applier.apply(null as never, done([plan([a, 999_999])]), io);
      await applier.apply(null as never, done([plan([a, b], { area: 'body', label: 'Sleep 5h', summary: 'You sleep 5h after late calls.' })]), io);
      await applier.apply(null as never, done([{ tool: JOIN_PROPOSAL, args: { constellations: [], drop_everything: true } }]), io);
      expect(claims.nodes().map(node => [node.label, node.summary])).toEqual([['Sleep 5h', 'You sleep 5h after late calls.']]);
      expect(logged.at(-1)).toBe('no plan');
    });
  });
});

describe('the nightly pass is a timer the model can move', () => {
  it('arms one night row at 03:00 in the owner\'s zone, beside the weekly one, and names which one ran', async () => {
    await inDo(async state => {
      ensureSchema(state.storage);
      let clock = NOW;
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => clock }), () => clock);
      const ran: string[] = [];
      const deps = { jobs, now: () => clock, zone: () => 'Asia/Kolkata', lifeReview: async (which: string) => { ran.push(which); } } as unknown as OneLoopDeps;
      await seedLoop(deps);
      await seedLoop(deps);
      const rows = () => jobs.upcoming(200).filter(job => job.kind === 'life_review');
      expect(rows().map(job => reviewOf(job.id)).sort()).toEqual(['night', 'week']);
      const night = rows().find(job => reviewOf(job.id) === 'night')!;
      expect(night.due_at).toBe(zonedMinute('2026-12-01', 3 * 60, 'Asia/Kolkata'));
      expect(await jobs.move(night.id, night.due_at! + 2 * 3_600_000, 'model')).toBe(true);
      clock = night.due_at! + 2 * 3_600_000;
      await runLoopTimer(deps, night.id);
      expect(ran).toEqual(['night']);
      const next = rows().find(job => reviewOf(job.id) === 'night')!;
      expect(next.id).not.toBe(night.id);
      expect(next.due_at).toBe(zonedMinute('2026-12-02', 3 * 60, 'Asia/Kolkata'));
      await armMemoryReview(jobs, 'night', clock, 'Asia/Kolkata');
      expect(rows().filter(job => reviewOf(job.id) === 'night')).toHaveLength(1);
    });
  });
});
