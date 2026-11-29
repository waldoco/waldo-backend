import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { firstReport } from '../src/output/first-report';
import type { Claim } from '../src/memory/claims';
import type { SourceProgress } from '../src/inbox/onboarding';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const claim = (id: number, text: string, source = 'inferred', extra: Partial<Claim> = {}) => ({ id, kind: 'fact', text, source, evidence: '', origin: null, status: 'active', created_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', seen_count: 1, ...extra }) as Claim;
const running: SourceProgress[] = [{ source: 'mail', state: 'reading', events: 1, items: 10 }];
const ended: SourceProgress[] = [{ source: 'mail', state: 'done', events: 2, items: 40 }, { source: 'contacts', state: 'skipped', events: 0, items: 0 }];
const inDo = (name: string, work: (sql: SqlStorage) => void) => runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(state.storage.sql));

describe('first_report: the dated snapshot at the end of onboarding', () => {
  it('is not taken while onboarding runs; is taken once after, and later claims do not enter it', async () => {
    await inDo('first-report-take', sql => {
      const report = firstReport(sql);
      expect(report.read([claim(1, 'Works at a design studio')], running, T)).toBeNull();
      expect(report.read([claim(1, 'Works at a design studio')], ended, T)!.entries.map(e => e.entry.claim)).toEqual(['Works at a design studio']);
      const later = report.read([claim(1, 'Works at a design studio'), claim(2, 'New since')], ended, T + 9_000)!;
      expect([later.taken_at, later.entries.length]).toEqual([T, 1]);
    });
  });
  it('only the owner\'s correction changes an entry, marked corrected by you', async () => {
    await inDo('first-report-correct', sql => {
      const report = firstReport(sql);
      report.read([claim(1, 'Runs on Tuesdays')], ended, T);
      const waldoRevision = claim(2, 'Runs on Wednesdays', 'inferred', { supersedes_id: 1 });
      expect(report.read([waldoRevision], ended, T)!.entries[0]).toMatchObject({ entry: { claim: 'Runs on Tuesdays' }, corrected_by_owner: false });
      const ownerFix = claim(3, 'Runs on Thursdays', 'stated', { supersedes_id: 1 });
      expect(report.read([ownerFix], ended, T)!.entries[0]).toMatchObject({ entry: { claim: 'Runs on Thursdays', set_by: 'owner' }, corrected_by_owner: true });
    });
  });
  it('a forget removes entries carrying the forgotten text', async () => {
    await inDo('first-report-forget', sql => {
      const report = firstReport(sql);
      report.read([claim(1, 'Close to Priya Marsh'), claim(2, 'Likes early runs')], ended, T);
      report.forget(['priya marsh']);
      expect(JSON.stringify(sql.exec('SELECT * FROM first_report').toArray())).not.toContain('Priya');
    });
  });
});
