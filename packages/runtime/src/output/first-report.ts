import { appFirstReportV1Schema } from '../../../contracts/src/app/screens';
import { holdsIn } from '../memory/forget-guard';
import type { Claim } from '../memory/claims';
import { setByOwner } from '../memory/life-view';
import { knowsPage } from './screen-routes';

// The first report (owner ruling, 29 Nov): a dated snapshot of what Waldo knew when onboarding ended. The loop takes it once, when
// the first run that started after every onboarding source was done or skipped has finished (take); nothing else takes it, and
// it is retaken only after the owner sets up again. Reading never takes it. Only the owner's corrections change it:
// an entry the owner corrected since (a newer owner-set claim superseding it) shows the correction, marked corrected by you.
type Sql = Pick<SqlStorage, 'exec'>;
const DDL = 'CREATE TABLE IF NOT EXISTS first_report (slot INTEGER PRIMARY KEY CHECK (slot = 1), taken_at INTEGER NOT NULL, claims_json TEXT NOT NULL)';
type Snap = Readonly<{ id: number; kind: string; text: string; source: string; last_seen_at: string; retired_at?: string | null }>;
// The owner's goal is a quest, not a claim: it enters the snapshot as one entry of its own, in their words, under this id, which
// no claim holds.
const GOAL_ENTRY_ID = 0;

export const firstReport = (sql: Sql) => {
  sql.exec(DDL);
  const held = () => sql.exec<{ taken_at: number; claims_json: string }>('SELECT taken_at, claims_json FROM first_report WHERE slot = 1').toArray()[0];
  return {
    // Takes the snapshot; true only the first time, so the caller announces it exactly once. goal: the owner's setup goal as
    // its line (onboarding/goal.ts), or null when none is open. replaceBefore: the owner set up again at this time, so a
    // snapshot taken before it is replaced, once.
    take(claims: readonly Claim[], now: number, goal: string | null = null, replaceBefore?: number): boolean {
      const before = held();
      if (before && (replaceBefore === undefined || before.taken_at >= replaceBefore)) return false;
      if (before) sql.exec('DELETE FROM first_report WHERE slot = 1');
      const snap: Snap[] = [
        ...(goal ? [{ id: GOAL_ENTRY_ID, kind: 'goal', text: goal, source: 'stated', last_seen_at: new Date(now).toISOString() }] : []),
        ...claims.filter(claim => !claim.retired_at).slice(0, 200).map(c => ({ id: c.id, kind: c.kind, text: c.text, source: c.source, last_seen_at: c.last_seen_at })),
      ];
      sql.exec('INSERT INTO first_report (slot, taken_at, claims_json) VALUES (1, ?, ?) ', now, JSON.stringify(snap));
      return true;
    },
    // The report as the owner sees it now; null until it was taken.
    read(claims: readonly Claim[], now: number) {
      const row = held();
      if (!row) return null;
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
      const carries = holdsIn(texts.map(text => text.trim()).filter(Boolean));
      const snap = (JSON.parse(row.claims_json) as Snap[]);
      const kept = snap.filter(entry => !carries(entry.text));
      sql.exec('UPDATE first_report SET claims_json = ? WHERE slot = 1', JSON.stringify(kept));
      return 0;
    },
  };
};
