import { appFirstReportV1Schema } from '../../../contracts/src/app/screens';
import type { Claim } from '../memory/claims';
import { setByOwner } from '../memory/life-view';
import type { SourceProgress } from '../inbox/onboarding';
import { knowsPage } from './screen-routes';

// The first report (owner ruling, 29 Nov): a dated snapshot of what Waldo knew when onboarding ended. It is taken the first time
// it is asked for once every onboarding source is done or skipped, and never retaken. Only the owner's corrections change it:
// an entry the owner corrected since (a newer owner-set claim superseding it) shows the correction, marked corrected by you.
type Sql = Pick<SqlStorage, 'exec'>;
const DDL = 'CREATE TABLE IF NOT EXISTS first_report (slot INTEGER PRIMARY KEY CHECK (slot = 1), taken_at INTEGER NOT NULL, claims_json TEXT NOT NULL)';
type Snap = Readonly<{ id: number; kind: string; text: string; source: string; last_seen_at: string; retired_at?: string | null }>;

export const onboardingEnded = (progress: readonly SourceProgress[]): boolean =>
  progress.length > 0 && progress.every(row => row.state === 'done' || row.state === 'skipped');

export const firstReport = (sql: Sql) => {
  sql.exec(DDL);
  const held = () => sql.exec<{ taken_at: number; claims_json: string }>('SELECT taken_at, claims_json FROM first_report WHERE slot = 1').toArray()[0];
  return {
    // The report, taking it now if onboarding has ended and none was taken; null while onboarding is still running.
    read(claims: readonly Claim[], progress: readonly SourceProgress[], now: number) {
      let row = held();
      if (!row) {
        if (!onboardingEnded(progress)) return null;
        const snap: Snap[] = claims.filter(claim => !claim.retired_at).slice(0, 200).map(c => ({ id: c.id, kind: c.kind, text: c.text, source: c.source, last_seen_at: c.last_seen_at }));
        sql.exec('INSERT INTO first_report (slot, taken_at, claims_json) VALUES (1, ?, ?) ON CONFLICT (slot) DO NOTHING', now, JSON.stringify(snap));
        row = held()!;
      }
      const snap = JSON.parse(row.claims_json) as Snap[];
      const correction = (id: number) => claims.find(claim => claim.supersedes_id === id && setByOwner(claim));
      const shown = snap.map(entry => { const fix = correction(entry.id); return { claim: (fix ?? entry) as Claim, corrected: fix !== undefined }; });
      const entries = knowsPage(shown.map(item => item.claim), now).entries;
      const corrected = new Set(shown.filter(item => item.corrected).map(item => String(item.claim.id)));
      return appFirstReportV1Schema.parse({ taken_at: row.taken_at, entries: entries.map(entry => ({ entry, corrected_by_owner: corrected.has(entry.id) })) });
    },
    forget(texts: readonly string[]): number {
      const row = held();
      if (!row) return 0;
      const needles = texts.map(text => text.trim().toLowerCase()).filter(Boolean);
      const snap = (JSON.parse(row.claims_json) as Snap[]);
      const kept = snap.filter(entry => !needles.some(needle => entry.text.toLowerCase().includes(needle)));
      sql.exec('UPDATE first_report SET claims_json = ? WHERE slot = 1', JSON.stringify(kept));
      return 0;
    },
  };
};
