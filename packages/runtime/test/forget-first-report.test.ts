import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { firstReport } from '../src/output/first-report';
import { ownerOutput } from '../src/output/owner-output';
import { ownerSkills } from '../src/skills/owner-skills';
import type { Claim } from '../src/memory/claims';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const claim = (id: number, text: string, source = 'inferred', extra: Partial<Claim> = {}) => ({ id, kind: 'fact', text, source, evidence: '', origin: null, status: 'active', created_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', seen_count: 1, ...extra }) as Claim;
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void> | void) => runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(state));

describe('first_report: the dated snapshot at the end of onboarding', () => {
  it('reading never takes it; take succeeds once and later claims do not enter it', async () => {
    await inDo('first-report-take', ({ storage: { sql } }) => {
      const report = firstReport(sql);
      expect(report.read([claim(1, 'Works at a design studio')], T)).toBeNull();
      expect(report.take([claim(1, 'Works at a design studio')], T)).toBe(true);
      expect(report.take([claim(1, 'x'), claim(2, 'y')], T + 1)).toBe(false);
      const later = report.read([claim(1, 'Works at a design studio'), claim(2, 'New since')], T + 9_000)!;
      expect([later.taken_at, later.entries.map(e => e.entry.claim)]).toEqual([T, ['Works at a design studio']]);
    });
  });
  it('only the owner\'s correction changes an entry, marked corrected by you', async () => {
    await inDo('first-report-correct', ({ storage: { sql } }) => {
      const report = firstReport(sql);
      report.take([claim(1, 'Runs on Tuesdays')], T);
      expect(report.read([claim(2, 'Runs on Wednesdays', 'inferred', { supersedes_id: 1 })], T)!.entries[0]).toMatchObject({ entry: { claim: 'Runs on Tuesdays' }, corrected_by_owner: false });
      expect(report.read([claim(3, 'Runs on Thursdays', 'stated', { supersedes_id: 1 })], T)!.entries[0]).toMatchObject({ entry: { claim: 'Runs on Thursdays', set_by: 'owner' }, corrected_by_owner: true });
    });
  });
  it('a forget removes entries carrying the forgotten text', async () => {
    await inDo('first-report-forget', ({ storage: { sql } }) => {
      const report = firstReport(sql);
      report.take([claim(1, 'Close to Priya Marsh'), claim(2, 'Likes early runs')], T);
      report.forget(['priya marsh']);
      expect(JSON.stringify(sql.exec('SELECT * FROM first_report').toArray())).not.toContain('Priya');
    });
  });
  it('the first take announces once through the outbox (constellation_first); a second take announces nothing', async () => {
    await inDo('first-report-announce', async state => {
      const announce = vi.fn(async () => undefined);
      const out = ownerOutput({ ctx: state, now: () => T, wakeLoop: () => undefined, schedulePush: async () => undefined, announce,
        push: { accessToken: undefined, send: fetch, today: () => '2026-11-29', targets: async () => [], retire: async () => undefined, log: () => undefined },
        screens: { jobs: () => ({ open: () => [], cancel: () => false }), claims: () => [], skills: () => ownerSkills(state.storage.sql, () => T), onboarding: () => [], healthHistory: async () => null,
          form: () => ({ timezone: 'UTC', busy: async () => null, readSeries: async () => null }) } });
      expect(await out.takeFirstReport([claim(1, 'a')])).toBe(true);
      expect(await out.takeFirstReport([claim(1, 'a')])).toBe(false);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith('constellation-first', expect.stringContaining('What Waldo knows'));
    });
  });
});
