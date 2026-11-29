import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { lifeModel, lifeSummary, type ApplyContext } from '../src/memory/life-model';

const inObject = <T>(name: string, work: (sql: SqlStorage) => T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_instance, state) => work(state.storage.sql));
let n = 0;
const waldo: ApplyContext = { by: 'waldo', external: false, now: 1_000, newId: () => `e${++n}` };
const owner: ApplyContext = { ...waldo, by: 'owner' };

describe('life model', () => {
  it('adds, revises and retires Waldo entries, keeping every revision', async () => {
    await inObject('life-1', sql => {
      const model = lifeModel(sql);
      const added = model.apply({ op: 'add', kind: 'projects', claim: 'Planning the Lisbon offsite', evidence: ['mail:1'], confidence: 0.6 }, waldo);
      expect(added.ok).toBe(true);
      const id = (added as { id: string }).id;
      expect(model.apply({ op: 'revise', id, claim: 'Offsite moved to Porto', evidence: ['mail:2'] }, { ...waldo, now: 2_000 })).toMatchObject({ ok: true, revision: 2 });
      expect(model.apply({ op: 'retire', id, reason: 'offsite done' }, { ...waldo, now: 3_000 })).toMatchObject({ ok: true, revision: 3 });
      expect(model.active()).toHaveLength(0);
      expect(model.history(id).map(h => h.op)).toEqual(['add', 'revise', 'retire']);
      expect(model.history(id)[0]!.claim).toBe('Planning the Lisbon offsite');
    });
  });
  it('locks an owner correction against Waldo', async () => {
    await inObject('life-2', sql => {
      const model = lifeModel(sql);
      const id = (model.apply({ op: 'add', kind: 'profile', claim: 'Prefers mornings', evidence: [], confidence: 0.5 }, waldo) as { id: string }).id;
      expect(model.apply({ op: 'revise', id, claim: 'Prefers evenings' }, owner)).toMatchObject({ ok: true });
      expect(model.apply({ op: 'revise', id, claim: 'Prefers mornings' }, waldo)).toEqual({ ok: false, reason: 'locked' });
      expect(model.apply({ op: 'retire', id, reason: 'x' }, waldo)).toEqual({ ok: false, reason: 'locked' });
      expect(model.get(id)).toMatchObject({ claim: 'Prefers evenings', set_by: 'owner', locked: true });
    });
  });
  it('requires a department on health entries and only there', async () => {
    await inObject('life-3', sql => {
      const model = lifeModel(sql);
      expect(model.apply({ op: 'add', kind: 'health', claim: 'Sleeps late on Fridays', evidence: [], confidence: 0.5 }, waldo)).toEqual({ ok: false, reason: 'invalid' });
      expect(model.apply({ op: 'add', kind: 'people', department: 'sleep', claim: 'x', evidence: [], confidence: 0.5 }, waldo)).toEqual({ ok: false, reason: 'invalid' });
      expect(model.apply({ op: 'add', kind: 'health', department: 'sleep', claim: 'Sleeps late on Fridays', evidence: [], confidence: 0.5 }, waldo).ok).toBe(true);
    });
  });
  it('never writes a health number drawn from outside content', async () => {
    await inObject('life-4', sql => {
      const model = lifeModel(sql);
      expect(model.apply({ op: 'add', kind: 'health', department: 'recovery', claim: 'Resting heart rate is 99', evidence: ['mail:x'], confidence: 0.5 }, { ...waldo, external: true })).toEqual({ ok: false, reason: 'health_number' });
      expect(model.apply({ op: 'add', kind: 'health', department: 'recovery', claim: 'Resting heart rate ran 61 this week', evidence: ['get_health'], confidence: 0.5 }, waldo)).toEqual({ ok: false, reason: 'health_number' });
      expect(model.apply({ op: 'add', kind: 'health', department: 'conditions_goals', claim: 'Goal: run 10 km', evidence: [], confidence: 1 }, owner).ok).toBe(true);
    });
  });
  it('summarises owner entries first', async () => {
    await inObject('life-5', sql => {
      const model = lifeModel(sql);
      model.apply({ op: 'add', kind: 'people', claim: 'Sam is a cofounder', evidence: [], confidence: 0.9 }, waldo);
      model.apply({ op: 'add', kind: 'profile', claim: 'Vegetarian', evidence: [], confidence: 1 }, owner);
      const summary = lifeSummary(model);
      expect(summary.indexOf('Vegetarian')).toBeLessThan(summary.indexOf('Sam'));
      expect(model.counts()).toEqual({ people: 1, profile: 1 });
    });
  });
});
