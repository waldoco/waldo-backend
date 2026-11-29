// Per-owner model cost (ruling 24): each call's cost by day and role, read against the $15 monthly target and the $50 ceiling.
// The ceiling is a fence the caller enforces; this only counts. Amounts and role names only.
type Sql = Pick<SqlStorage, 'exec'>;
export const COST_TARGET_USD = 15;
export const COST_CEILING_USD = 50;
export const ownerCost = (sql: Sql) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS owner_cost (day TEXT NOT NULL, role TEXT NOT NULL, usd REAL NOT NULL CHECK (usd >= 0), calls INTEGER NOT NULL,
    PRIMARY KEY (day, role))`);
  return {
    add(day: string, role: string, usd: number): void {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^[a-z_]{1,32}$/.test(role) || !Number.isFinite(usd) || usd < 0) throw new Error('invalid cost entry');
      sql.exec('INSERT INTO owner_cost (day, role, usd, calls) VALUES (?, ?, ?, 1) ON CONFLICT (day, role) DO UPDATE SET usd = usd + excluded.usd, calls = calls + 1', day, role, usd);
    },
    month(month: string): Readonly<{ usd: number; byRole: Readonly<Record<string, number>>; overTarget: boolean; atCeiling: boolean }> {
      const rows = sql.exec<{ role: string; usd: number }>("SELECT role, SUM(usd) AS usd FROM owner_cost WHERE substr(day, 1, 7) = ? GROUP BY role", month).toArray();
      const usd = rows.reduce((sum, row) => sum + row.usd, 0);
      return { usd, byRole: Object.fromEntries(rows.map(row => [row.role, row.usd])), overTarget: usd > COST_TARGET_USD, atCeiling: usd >= COST_CEILING_USD };
    },
  };
};
