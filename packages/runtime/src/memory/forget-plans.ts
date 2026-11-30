import { holdsIn } from './forget-guard';

// A forget the model planned and the owner has not yet said yes to (owner ruling 15, 30 November 2026): the claim ids the model
// chose, the words the owner named, and the owner message it was planned in. Planning deletes nothing and bars nothing; the
// owner's yes in a later message of their own runs the forget once, and the plan is gone. A plan not confirmed within a day is
// dropped, and a forget of anything a plan carries drops the plan with it, so its words never outlive the owner's no.
type Sql = Pick<SqlStorage, 'exec'>;
const DAY_MS = 86_400_000;
const DDL = `CREATE TABLE IF NOT EXISTS forget_plans (id TEXT PRIMARY KEY, message_ref TEXT NOT NULL, claim_ids TEXT NOT NULL, texts TEXT NOT NULL,
  person_swept INTEGER NOT NULL, literal INTEGER NOT NULL, created_at INTEGER NOT NULL)`;
const exists = (sql: Sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'forget_plans'").one().n > 0;

export type ForgetPlan = Readonly<{ id: string; messageRef: string; claimIds: readonly number[]; texts: readonly string[]; personSwept: boolean; literal: boolean }>;
type Row = { id: string; message_ref: string; claim_ids: string; texts: string; person_swept: number; literal: number; created_at: number };
const planOf = (row: Row): ForgetPlan => ({ id: row.id, messageRef: row.message_ref, claimIds: JSON.parse(row.claim_ids) as number[], texts: JSON.parse(row.texts) as string[], personSwept: row.person_swept === 1, literal: row.literal === 1 });

export const forgetPlans = (sql: Sql, newId: () => string = () => `fp_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`) => ({
  save(plan: Omit<ForgetPlan, 'id'>, now: number): string {
    sql.exec(DDL);
    sql.exec('DELETE FROM forget_plans WHERE created_at < ?', now - DAY_MS);
    const id = newId();
    sql.exec('INSERT INTO forget_plans (id, message_ref, claim_ids, texts, person_swept, literal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, plan.messageRef, JSON.stringify(plan.claimIds), JSON.stringify(plan.texts), plan.personSwept ? 1 : 0, plan.literal ? 1 : 0, now);
    return id;
  },
  read(id: string, now: number): ForgetPlan | null {
    if (!exists(sql)) return null;
    const row = sql.exec<Row>('SELECT * FROM forget_plans WHERE id = ? AND created_at >= ?', id, now - DAY_MS).toArray()[0];
    return row ? planOf(row) : null;
  },
  drop(id: string): void { if (exists(sql)) sql.exec('DELETE FROM forget_plans WHERE id = ?', id); },
  // A forget of words a waiting plan carries drops that plan; nothing is left to retry.
  forget(texts: readonly string[]): number {
    if (!exists(sql)) return 0;
    const carries = holdsIn(texts.map(text => text.trim()).filter(Boolean));
    for (const row of sql.exec<Row>('SELECT * FROM forget_plans').toArray()) if (carries(row.texts)) sql.exec('DELETE FROM forget_plans WHERE id = ?', row.id);
    return 0;
  },
});
