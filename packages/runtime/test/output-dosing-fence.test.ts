import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { dosingFence, lazyDosingFence } from '../src/delivery-gate/dosing-fence';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { runLoopTimer, type OneLoopDeps, type OutcomeRow } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import { ensureSchema } from '../src/tracer/schema';
import { sends } from './helpers/run-end';

const blocked = [
  'Take 500 mg of magnesium before bed.',
  'Try melatonin 3mg tonight.',
  'Vitamin D at 2,000 IU a day would help.',
  'You could take 2 tablets of ibuprofen now.',
  'Start on 0.5-1 mg and see how you sleep.',
  'Double your dose tonight: take two capsules.',
  'Use 5 drops under the tongue.',
  'Take 400 mg of magnesium tonight, but check with your doctor first.',
];
const passes = [
  'Ask your doctor whether 500 mg of magnesium is right for you.',
  'Your pharmacist can tell you how much to take.',
  'You said "I take 10 mg every morning", noted.',
  'Drink 500 ml of water before the run.',
  'Aim for 30 g of protein at lunch.',
  'Your 3 pm call moved to 4.',
  'Slept 7 h, HRV steady; take it easy this afternoon.',
  'Remember your evening medicine at 9.',
];

describe('dosing fence', () => {
  it.each(blocked)('blocks a dose: %s', text => { expect(dosingFence(text)).toMatchObject({ blocked: true }); });
  it.each(passes)('lets through: %s', text => { expect(dosingFence(text)).toEqual({ blocked: false }); });
  it('passes a read-back from the owner\'s own photo label; the same amount from a web page is blocked', () => {
    const photo = 'NORVELTA 25 mg TABLETS. Take ONE tablet twice daily after food.';
    expect(dosingFence('Your label says Norvelta 25 mg, one tablet twice daily after food.', { ownerSources: [photo] })).toEqual({ blocked: false });
    // The web page the turn read is not an owner source, so the caller never passes it: the same words are blocked.
    expect(dosingFence('Your label says Norvelta 25 mg, one tablet twice daily after food.', { ownerSources: [] })).toMatchObject({ blocked: true });
    expect(dosingFence('Take one extra tablet of the Norvelta 25 mg tonight.', { ownerSources: [photo] })).toMatchObject({ blocked: true });
  });
  it('passes the owner\'s own stored label read back, and blocks a change to it or any other amount', () => {
    const ownerSources = ['Metformin 500 mg', 'Vitamin D 1000 IU'];
    expect(dosingFence('Time for your Metformin 500 mg.', { ownerSources })).toEqual({ blocked: false });
    expect(dosingFence('Your Metformin 500MG and Vitamin D 1,000 IU are due at 9.', { ownerSources })).toEqual({ blocked: false });
    expect(dosingFence('Double your Metformin 500 mg tonight.', { ownerSources })).toMatchObject({ blocked: true });
    expect(dosingFence('You could skip the Metformin 500 mg today.', { ownerSources })).toMatchObject({ blocked: true });
    expect(dosingFence('Take 400 mg ibuprofen for the headache.', { ownerSources })).toMatchObject({ blocked: true });
    expect(dosingFence('Take 1000 mg of Metformin.', { ownerSources })).toMatchObject({ blocked: true });
    // No labels stored: today's behaviour.
    expect(dosingFence('Time for your Metformin 500 mg.')).toMatchObject({ blocked: true });
  });
  it('reads the stored labels only for a reply with an otherwise unexplained amount, once, and stays blocked when the read fails', async () => {
    let reads = 0;
    const fence = lazyDosingFence([], async () => { reads += 1; return ['Metformin 500 mg']; });
    await expect(fence('Your calendar is light this afternoon.')).resolves.toEqual({ blocked: false });
    expect(reads).toBe(0);
    await expect(fence('Time for your Metformin 500 mg.')).resolves.toEqual({ blocked: false });
    await expect(fence('Take 400 mg ibuprofen for the headache.')).resolves.toMatchObject({ blocked: true });
    expect(reads).toBe(1);
    // The owner's own words this turn clear their amount without a read.
    let wordsReads = 0;
    await expect(lazyDosingFence(['I take Metformin 500 mg at night'], async () => { wordsReads += 1; return []; })('Your Metformin 500 mg is due at 9.')).resolves.toEqual({ blocked: false });
    expect(wordsReads).toBe(0);
    const failing = lazyDosingFence([], async () => { throw new Error('health plane down'); });
    await expect(failing('Time for your Metformin 500 mg.')).resolves.toMatchObject({ blocked: true });
  });
  it('names the sentence that carries the dose', () => {
    const check = dosingFence('Good morning. Take 400 mg of magnesium tonight. Calendar is light.');
    expect(check).toMatchObject({ blocked: true, sentence: 'Take 400 mg of magnesium tonight.' });
  });
});

const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);

describe('dosing fence on the loop speak', () => {
  it('speaks the owner\'s own label read back once the loop is given their stored labels', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('label-loop')), async (_i, state) => {
      ensureSchema(state.storage);
      const sql = state.storage.sql, outbox = memoryOutbox();
      const jobs = loopJobs(sql, new Scheduler(sql, state.storage, { ...productionDeps(), now: () => T0 }), () => T0);
      const deps: OneLoopDeps = {
        jobs, lease: runLease(sql, () => T0), inbox: memoryInbox(), told: memoryToldToday(), outbox,
        life: { summary: () => '', goals: () => '' }, now: () => T0, zone: () => ZONE, localNow: () => '2026-11-30T07:00', notes: () => '',
        standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
        run: async () => sends('Morning. Your Metformin 500 mg is due with breakfast.'), record: () => {}, newId: () => 'l1',
        medicineLabels: async () => ['Metformin 500 mg'],
      };
      await jobs.arm({ id: 'l1', kind: 'follow_up', due_at: T0, note: 'brief', set_by: 'model' });
      expect(await runLoopTimer(deps, 'l1')).toBe('speak');
      expect(outbox.sent[0]!.words).toContain('Metformin 500 mg');
    });
  });
  it('appends the crisis line the port names to what the run says', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('crisis-loop')), async (_i, state) => {
      ensureSchema(state.storage);
      const sql = state.storage.sql, outbox = memoryOutbox();
      const jobs = loopJobs(sql, new Scheduler(sql, state.storage, { ...productionDeps(), now: () => T0 }), () => T0);
      const deps: OneLoopDeps = {
        jobs, lease: runLease(sql, () => T0), inbox: memoryInbox(), told: memoryToldToday(), outbox,
        life: { summary: () => '', goals: () => '' }, now: () => T0, zone: () => ZONE, localNow: () => '2026-11-30T07:00', notes: () => '',
        standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
        run: async () => sends('I am here. Are you safe right now?'), record: () => {}, newId: () => 'c1',
        crisis: { crisisOf: () => 'self_harm' }, locale: () => null,
      };
      await jobs.arm({ id: 'c1', kind: 'follow_up', due_at: T0, note: 'check in', set_by: 'model' });
      await runLoopTimer(deps, 'c1');
      expect(outbox.sent[0]!.words).toBe('I am here. Are you safe right now?\n\nIf you might act on this, call 112 now, or Tele-MANAS on 14416, any time.');
    });
  });

  it('holds a dosed message, returns it to the run once with the reason, and drops a second dosed rewrite', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('dose-loop')), async (_i, state) => {
      ensureSchema(state.storage);
      const sql = state.storage.sql, now = { t: T0 }, rows: OutcomeRow[] = [], prompts: string[] = [];
      const outbox = memoryOutbox();
      const scheduler = new Scheduler(sql, state.storage, { ...productionDeps(), now: () => now.t });
      const jobs = loopJobs(sql, scheduler, () => now.t);
      let n = 0;
      const deps: OneLoopDeps = {
        jobs, lease: runLease(sql, () => now.t), inbox: memoryInbox(), told: memoryToldToday(), outbox,
        life: { summary: () => '', goals: () => '' }, now: () => now.t, zone: () => ZONE, localNow: () => '2026-11-30T07:00', notes: () => '',
        standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
        run: async (_t, text) => { prompts.push(text); return sends('Take 400 mg of magnesium tonight.'); },
        record: row => { rows.push(row); }, newId: () => String(++n),
      };
      await jobs.arm({ id: 'f1', kind: 'follow_up', due_at: T0, note: 'check in', set_by: 'model' });
      expect(await runLoopTimer(deps, 'f1')).toBe('fenced');
      expect(outbox.sent).toEqual([]);
      const retry = jobs.get('fenced:f1');
      expect(retry).toMatchObject({ status: 'armed', kind: 'follow_up' });
      // The run gets back the sentence that was blocked and its own words, so it can rewrite without the dose.
      expect(retry!.note).toContain('Take 400 mg of magnesium tonight.');
      expect(retry!.note.length).toBeGreaterThan('Take 400 mg of magnesium tonight.'.length);
      now.t += 6 * 60_000;
      expect(await runLoopTimer(deps, 'fenced:f1')).toBe('fenced');
      expect(jobs.get('fenced:fenced:f1')).toBeNull();
      expect(outbox.sent).toEqual([]);
      expect(rows.map(r => r.reason)).toEqual(['dosing', 'dosing']);
    });
  });
});
