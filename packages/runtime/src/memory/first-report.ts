import { appFirstReportV1Schema, type AppKnowsEntryV1 } from '../../../contracts/src/app/screens';
import { knowsPage } from '../output/screen-routes';
import type { Claim } from './claims';
import type { OwnerKnowsEdit } from './owner-edits';

// The first report (app.v1 first report): a dated snapshot of the life model, taken once when onboarding ends. The live map
// keeps growing; this does not. Only the owner's own edits change it, and a changed entry says so.
type Sql = Pick<SqlStorage, 'exec'>;
type Entry = Readonly<{ entry: AppKnowsEntryV1; corrected_by_owner: boolean }>;

export const firstReport = (sql: Sql) => {
  sql.exec('CREATE TABLE IF NOT EXISTS first_report (id INTEGER PRIMARY KEY CHECK (id = 1), taken_at INTEGER NOT NULL, entries TEXT NOT NULL)');
  const read = () => {
    const row = sql.exec<{ taken_at: number; entries: string }>('SELECT taken_at, entries FROM first_report WHERE id = 1').toArray()[0];
    return row ? appFirstReportV1Schema.parse({ taken_at: row.taken_at, entries: JSON.parse(row.entries) as Entry[] }) : null;
  };
  const write = (entries: readonly Entry[]) => { sql.exec('UPDATE first_report SET entries = ? WHERE id = 1', JSON.stringify(entries)); };
  return {
    read,
    // Taken once: a second call (a retried onboarding finish) keeps the first snapshot.
    take(claims: readonly Claim[], now: number): boolean {
      const entries: Entry[] = knowsPage(claims, now).entries.map(entry => ({ entry, corrected_by_owner: false }));
      return sql.exec('INSERT OR IGNORE INTO first_report (id, taken_at, entries) VALUES (1, ?, ?)', now, JSON.stringify(entries)).rowsWritten > 0;
    },
    // The owner's edit, once applied to memory, applied to the snapshot entry it names. An added entry is not in the snapshot.
    ownerEdited(edit: OwnerKnowsEdit, now: number): boolean {
      const report = read();
      if (!report || edit.action === 'add' || edit.action === 'undo_revision') return false;
      const at = report.entries.findIndex(item => item.entry.id === edit.id);
      if (at < 0) return false;
      const { entry } = report.entries[at]!;
      const changed: AppKnowsEntryV1 = edit.action === 'correct' ? { ...entry, claim: edit.claim, set_by: 'owner', last_checked: now }
        : edit.action === 'retire' ? { ...entry, status: 'retired', set_by: 'owner', last_checked: now }
          : { ...entry, set_by: 'owner', last_checked: now };
      write(report.entries.map((item, index) => (index === at ? { entry: changed, corrected_by_owner: edit.action !== 'confirm' || item.corrected_by_owner } : item)));
      return true;
    },
  };
};
