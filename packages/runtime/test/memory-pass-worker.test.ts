import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { episodeIndex, NIGHTLY_THROUGH_KEY, OWNER_SAID } from '../src/channels/episodes';
import { claimStore, HEALTH_NOTES_OFF } from '../src/memory/claims';
import { MEMORY_PASS_CHUNK_ATTEMPTS, MEMORY_PASS_PROPOSAL, memoryPassApplier, startMemoryPass } from '../src/memory/memory-pass';
import { memoryBriefFor } from '../src/memory/worker-brief';
import { jobBook } from '../src/tasks/jobs';
import { jobTools, MEMORY_PASS_ORIGIN, MEMORY_READER } from '../src/tasks/profiles';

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

const setup = (state: DurableObjectState, heldWords: string[] = [], healthNotes = true) => {
  const sql = state.storage.sql, kv = state.storage.kv;
  const claims = claimStore(sql, work => state.storage.transactionSync(work));
  const episodes = episodeIndex(sql);
  let n = 0;
  const book = jobBook(sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const held = () => (text: string) => heldWords.some(word => text.includes(word));
  const logs: { detail: string; refused: readonly number[] }[] = [];
  const after: boolean[] = [];
  const applier = memoryPassApplier({ claims, kv, episodes, held, now: () => NOW, transaction: work => state.storage.transactionSync(work), health: () => healthNotes, validity: false,
    after: more => { after.push(more); }, log: (detail, refused) => { logs.push({ detail, refused }); } });
  const start = (night = '2026-11-30') => startMemoryPass({ book, kv, episodes, now: NOW, night, surface: 'app', held: [], validity: false });
  const view = { episodes, held, timezone: 'UTC', visible: () => claims, health: healthNotes };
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
      expect(jobTools(row)).toEqual(MEMORY_READER);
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
      // No count of jobs a night: the owner's spend budget bounds it, and only a chunk no worker digests is passed over.
      for (let i = 0; i < 4; i += 1) episodes.add(`app-${10 + i}`, OWNER_SAID, `Later turn ${i}`, NOW - HOUR + i);
      const codes: string[] = [];
      for (let i = 0; i < MEMORY_PASS_CHUNK_ATTEMPTS + 1; i += 1) { const made = start('2026-12-01'); codes.push(made.code); if (made.code === 'enqueued') book.cancel(made.job.id, 'owner'); }
      expect(codes).toEqual([...Array(MEMORY_PASS_CHUNK_ATTEMPTS).fill('enqueued'), 'skipped']);
    });
  });

});

// One pass over the turns given: the worker proposes these ops and the brain applies them.
const pass = async (state: DurableObjectState, turns: readonly (readonly [string, string, string])[], proposed: Record<string, unknown>, heldWords: string[] = [], healthNotes = true) => {
  const run = setup(state, heldWords, healthNotes);
  turns.forEach(([id, speaker, text], i) => run.episodes.add(id, speaker as typeof OWNER_SAID, text, NOW - 5 * HOUR + i));
  const made = run.start();
  if (made.code !== 'enqueued') throw new Error(made.code);
  const row = run.book.get(made.job.id)!;
  const brief = memoryBriefFor({ claims: () => run.claims.claims(), visible: () => run.claims, memoryPass: run.view }, '', row);
  await run.applier.apply(row, done(ops(proposed)), io);
  const claim = (text: string) => run.claims.claims().find(each => each.text === text);
  return { ...run, brief, claim };
};
const health = (text: string, evidence: string) => ({ ...added(text, evidence), kind: 'health' });

describe('what the worker pass keeps as the owner\'s words', () => {
  const OWN = 'my sister is called Mira. Look what Sam wrote:', QUOTE = 'I swim every Friday before work';
  const both = { add: [added('Has a sister called Mira', 'my sister is called Mira'), added('Swims every Friday before work', QUOTE)] };

  it('a fact inside a quote the owner pasted never becomes owner-grounded; the owner\'s own words beside it do', async () => {
    await inDo(async state => {
      const { claim } = await pass(state, [['tg-1', OWNER_SAID, OWN], ['tg-1', 'quoted', QUOTE]], both);
      expect(claim('Has a sister called Mira')).toMatchObject({ origin: 'owner', verification_status: 'owner-grounded' });
      expect(claim('Swims every Friday before work')?.origin ?? null).not.toBe('owner');
      expect(claim('Swims every Friday before work')?.verification_status ?? null).not.toBe('owner-grounded');
    });
  });

  it('a whole message indexed before the split grounds nothing as the owner\'s words', async () => {
    await inDo(async state => {
      const { claim } = await pass(state, [['tg-old', 'owner', `${OWN}\n${QUOTE}`]], both);
      for (const text of ['Has a sister called Mira', 'Swims every Friday before work']) expect(claim(text)?.origin ?? null).not.toBe('owner');
    });
  });

  it('a turn a forget held is read once the forget finishes, and learned then', async () => {
    await inDo(async state => {
      const heldWords = ['Juniper'];
      const run = setup(state, heldWords);
      run.episodes.add('app-1', OWNER_SAID, 'Juniper is my cat', NOW - 4 * HOUR);
      const first = run.start();
      if (first.code !== 'enqueued') throw new Error(first.code);
      expect(memoryBriefFor({ claims: () => run.claims.claims(), visible: () => run.claims, memoryPass: run.view }, '', run.book.get(first.job.id)!)).not.toContain('Juniper');
      await run.applier.apply(run.book.get(first.job.id)!, done(ops({ add: [added('Has a cat called Juniper', 'Juniper is my cat')] })), io);
      expect(run.claims.claims()).toEqual([]);
      run.book.cancel(first.job.id, 'owner');
      heldWords.length = 0;
      const second = run.start('2026-12-01');
      if (second.code !== 'enqueued') throw new Error(second.code);
      expect(memoryBriefFor({ claims: () => run.claims.claims(), visible: () => run.claims, memoryPass: run.view }, '', run.book.get(second.job.id)!)).toContain('Juniper is my cat');
      await run.applier.apply(run.book.get(second.job.id)!, done(ops({ add: [added('Has a cat called Juniper', 'Juniper is my cat')] })), io);
      expect(run.claims.claims().map(each => each.text)).toEqual(['Has a cat called Juniper']);
    });
  });
});

describe('health in the worker pass', () => {
  const SAID = 'I sleep badly after late coffee. Please keep my evenings calm.';
  const proposed = { add: [health('Sleeps badly after late coffee', 'I sleep badly after late coffee'), { ...added('Wants calm evenings', 'Please keep my evenings calm'), kind: 'preference' }] };

  it.each([[false, ['preference']], [true, ['health', 'preference']]] as const)('with health notes on=%s, the pass keeps %j, and the worker is told when they are off', async (on, kinds) => {
    await inDo(async state => {
      const { claims, brief } = await pass(state, [['app-1', OWNER_SAID, SAID]], proposed, [], on);
      expect(claims.claims().map(claim => claim.kind).sort()).toEqual([...kinds]);
      expect(brief.includes(HEALTH_NOTES_OFF)).toBe(!on);
    });
  });

  it('keeps a reading that only forwarded text carries as Waldo\'s read, whatever the evidence quotes', async () => {
    await inDo(async state => {
      const { claims } = await pass(state, [['tg-1', 'owner', 'Lab report. Resting HR 58 bpm'], ['tg-2', OWNER_SAID, 'Keep this for me please']],
        { add: [health('Resting HR 58 bpm', 'Keep this for me please')] });
      expect(claims.claims().map(claim => [claim.kind, claim.source, claim.origin === 'owner'])).toEqual([['health', 'inferred', false]]);
      expect(claims.holds()).toEqual([]);
    });
  });

  it('keeps a relayed reading whose numbers the owner typed only about other things as Waldo\'s read', async () => {
    await inDo(async state => {
      const { claims } = await pass(state, [['app-1', OWNER_SAID, 'Laundry at 6, then the 16 bus home.'], ['app-2', OWNER_SAID, 'How did I sleep?'], ['app-2-reply', 'waldo', 'You slept 6 hours and your HRV was 16.']],
        { add: [health('On 13 Oct slept 6 hours, HRV 16', 'How did I sleep?')] });
      expect(claims.claims().map(claim => [claim.kind, claim.source, claim.origin === 'owner'])).toEqual([['health', 'inferred', false]]);
      expect(claims.holds()).toEqual([]);
    });
  });
});
