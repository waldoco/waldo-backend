import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TaskResult } from '@waldo/contracts';
import { claimStore, evidenceRefsOf } from '../src/memory/claims';
import { HEALTH_INTAKE_PROPOSAL, healthIntakeApplier, healthIntakePending, startHealthIntake } from '../src/onboarding/health-intake';
import { jobBook, taskBrief, type JobRow } from '../src/tasks/jobs';
import { HEALTH_INTAKE_READER, jobTools } from '../src/tasks/profiles';

let sequence = 0;
const T0 = Date.parse('2026-11-30T09:00:00Z');
const withSql = <T>(fn: (sql: SqlStorage, transaction: <R>(work: () => R) => R) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`health-intake-${sequence++}`)), (_instance, state) => fn(state.storage.sql, (work) => state.storage.transactionSync(work)));
const book = (sql: SqlStorage, now: () => number) => { let n = 0; return jobBook(sql, { now, newId: () => `job-${n += 1}`, newToken: () => `tok-${n += 1}` }); };
const proposal = (args: Record<string, unknown>) => ({ tool: HEALTH_INTAKE_PROPOSAL, why: 'first read', args });
const result = (proposals: TaskResult['proposals']): TaskResult => ({ status: 'done', summary: 'Read the history.', findings: [], proposals, left: [] });

describe('the health intake: when it starts', () => {
  it('writes one deep job once per owner, only while the owner lets a model read their health, with only the health reads', async () => {
    await withSql((sql) => {
      const now = () => T0, jobs = book(sql, now);
      let started: number | null = null, readable = false;
      const deps = { book: jobs, now, surface: 'app', held: [], readable: () => readable, started: () => started, markStarted: (at: number) => { started = at; } };
      expect(startHealthIntake(deps).code).toBe('health_off');
      expect(healthIntakePending(jobs, started)).toBe(false);
      readable = true;
      const made = startHealthIntake(deps);
      expect(made.code).toBe('enqueued');
      if (made.code !== 'enqueued') return;
      expect(made.job.origin).toBe('machine:health_intake');
      expect(jobTools(made.job)).toEqual(HEALTH_INTAKE_READER);
      const brief = taskBrief(made.job);
      expect(brief.effort).toBe('deep');
      // The brief names the tools it explores with and the proposal it hands back.
      for (const name of [...HEALTH_INTAKE_READER, HEALTH_INTAKE_PROPOSAL]) expect(`${brief.goal}\n${brief.done_when}`).toContain(name);
      expect(startHealthIntake(deps).code).toBe('started');
      expect(healthIntakePending(jobs, started)).toBe(true);
      jobs.cancel(made.job.id, 'owner');
      expect(healthIntakePending(jobs, started)).toBe(false);
    });
  });
});

describe('the health intake: what the brain writes', () => {
  const sleepBaseline = { department: 'sleep', area: 'body', entry: 'baseline', text: 'Usually sleeps longer on weekends and is steady through the week.', confidence: 'medium', confidence_reason: 'Two years of nights, a few gaps in summer.',
    evidence: [{ ref: 'query_health:aggregate:sleep_duration:dow', label: 'sleep by day of week over the whole history' }] };
  const question = { department: 'mind_cognition', area: 'mind', entry: 'question', text: 'Ask whether the quieter evenings since October were on purpose.', confidence: 'low', confidence_reason: 'Only mindful minutes speak to it.' };
  const io = (onSettle: () => void) => ({ trace: 't', current: async () => undefined, settle: onSettle });

  it('a baseline becomes its department\'s standing baseline; other proposals are filed under their department; a reading is kept, unknown departments and repeats are dropped', async () => {
    await withSql(async (sql, transaction) => {
      const claims = claimStore(sql, transaction);
      let settled = 0;
      const apply = healthIntakeApplier({ claims, now: () => T0, transaction });
      expect(await apply.apply({} as JobRow, result([
        proposal(sleepBaseline),
        proposal(question),
        proposal(question),
        proposal({ ...sleepBaseline, department: 'recovery_autonomic', text: 'Resting heart rate sits at 52 bpm.' }),
        proposal({ ...sleepBaseline, department: 'Sleep' }),
        { tool: 'remember', why: 'x', args: { text: 'not an intake proposal' } },
      ]), io(() => { settled += 1; }))).toBe('skipped');
      expect(settled).toBe(1);
      const baseline = claims.claims().filter(claim => claim.baseline === 1);
      expect(baseline.map(claim => [claim.department, claim.kind, claim.area, claim.origin, claim.confidence, claim.text])).toEqual(expect.arrayContaining([
        ['sleep', 'health', 'body', 'agent', 'medium', sleepBaseline.text],
        ['recovery_autonomic', 'health', 'body', 'agent', 'medium', 'Resting heart rate sits at 52 bpm.'],
      ]));
      expect(baseline).toHaveLength(2);
      expect(evidenceRefsOf(baseline[0]!)).toEqual([{ kind: 'health', ref: 'query_health:aggregate:sleep_duration:dow', label: 'sleep by day of week over the whole history' }]);
      const filed = claims.claims().filter(claim => claim.origin === 'health_intake');
      expect(filed.map(claim => [claim.kind, claim.department, claim.area, claim.confidence])).toEqual([['followup', 'mind_cognition', 'mind', 'low']]);
    });
  });

  it('with the owner\'s health memory off, nothing is kept and the job still settles', async () => {
    await withSql(async (sql, transaction) => {
      const claims = { ...claimStore(sql, transaction), keepsHealth: () => false };
      let settled = 0;
      await healthIntakeApplier({ claims, now: () => T0, transaction }).apply({} as JobRow, result([proposal(sleepBaseline), proposal(question)]), io(() => { settled += 1; }));
      expect(settled).toBe(1);
      expect(claims.claims()).toEqual([]);
    });
  });
});
