// ONE_LOOP: the owner's own skills, loadable how-tos written in words (how this owner likes travel booked, how Waldo should
// read their training week). Beside the reviewed catalogue, never in place of it. Waldo writes a new version as it learns;
// the owner can read and edit every one, and an owner's edit locks the skill against Waldo, whose later edits wait as a
// proposal the owner accepts or drops. Every version is kept.

type Sql = Pick<SqlStorage, 'exec'>;
export type SkillAuthor = 'waldo' | 'owner';
export type OwnerSkill = Readonly<{ name: string; summary: string; body: string; version: number; set_by: SkillAuthor; locked: boolean; proposal: string | null; retired: boolean }>;
export type SkillWrite = Readonly<{ ok: true; applied: 'version' | 'proposal'; version: number }> | Readonly<{ ok: false; reason: 'invalid' | 'not_found' | 'no_proposal' }>;

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_BODY = 8_000;
const MAX_SUMMARY = 200;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS owner_skills (
    name TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    body TEXT NOT NULL,
    version INTEGER NOT NULL,
    set_by TEXT NOT NULL CHECK (set_by IN ('waldo','owner')),
    locked INTEGER NOT NULL DEFAULT 0,
    proposal TEXT,
    proposal_summary TEXT,
    retired INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS owner_skill_versions (
    name TEXT NOT NULL, version INTEGER NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL, set_by TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (name, version)
  )`,
];

type Row = { name: string; summary: string; body: string; version: number; set_by: SkillAuthor; locked: number; proposal: string | null; proposal_summary: string | null; retired: number };
const toSkill = (row: Row): OwnerSkill => ({ name: row.name, summary: row.summary, body: row.body, version: row.version, set_by: row.set_by, locked: row.locked === 1, proposal: row.proposal, retired: row.retired === 1 });

export const ownerSkills = (sql: Sql, now: () => number) => {
  for (const statement of SCHEMA) sql.exec(statement);
  const row = (name: string) => sql.exec<Row>('SELECT * FROM owner_skills WHERE name = ?', name).toArray()[0];
  const version = (name: string, next: number, summary: string, body: string, by: SkillAuthor, locked: boolean) => {
    sql.exec(`INSERT INTO owner_skills (name, summary, body, version, set_by, locked) VALUES (?,?,?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET summary = excluded.summary, body = excluded.body, version = excluded.version, set_by = excluded.set_by,
      locked = excluded.locked, proposal = NULL, proposal_summary = NULL, retired = 0`, name, summary, body, next, by, locked ? 1 : 0);
    sql.exec('INSERT INTO owner_skill_versions (name, version, summary, body, set_by, at) VALUES (?,?,?,?,?,?)', name, next, summary, body, by, now());
    return { ok: true as const, applied: 'version' as const, version: next };
  };
  const write = (name: string, summary: string, body: string, by: SkillAuthor): SkillWrite => {
    if (!NAME.test(name) || summary.trim() === '' || summary.length > MAX_SUMMARY || body.trim() === '' || body.length > MAX_BODY) return { ok: false, reason: 'invalid' };
    const current = row(name);
    if (current && current.locked === 1 && by === 'waldo') {
      sql.exec('UPDATE owner_skills SET proposal = ?, proposal_summary = ? WHERE name = ?', body, summary, name);
      return { ok: true, applied: 'proposal', version: current.version };
    }
    return version(name, (current?.version ?? 0) + 1, summary, body, by, by === 'owner' || current?.locked === 1);
  };
  return {
    write,
    // The owner takes Waldo's waiting proposal as the next version, which stays locked.
    accept: (name: string): SkillWrite => {
      const current = row(name);
      if (!current) return { ok: false, reason: 'not_found' };
      if (current.proposal === null) return { ok: false, reason: 'no_proposal' };
      return version(name, current.version + 1, current.proposal_summary ?? current.summary, current.proposal, 'owner', true);
    },
    drop: (name: string) => sql.exec('UPDATE owner_skills SET proposal = NULL, proposal_summary = NULL WHERE name = ?', name).rowsWritten > 0,
    retire: (name: string, by: SkillAuthor) => sql.exec(`UPDATE owner_skills SET retired = 1 WHERE name = ?${by === 'waldo' ? ' AND locked = 0' : ''}`, name).rowsWritten > 0,
    load: (name: string): OwnerSkill | null => { const found = row(name); return found && found.retired === 0 ? toSkill(found) : null; },
    all: (): readonly OwnerSkill[] => sql.exec<Row>('SELECT * FROM owner_skills ORDER BY name').toArray().map(toSkill),
    versions: (name: string) => sql.exec<{ version: number; set_by: SkillAuthor; at: number }>('SELECT version, set_by, at FROM owner_skill_versions WHERE name = ? ORDER BY version', name).toArray(),
    // The index every run's inventory carries: names and one-line summaries, never bodies.
    index: (): string => {
      const live = sql.exec<{ name: string; summary: string }>('SELECT name, summary FROM owner_skills WHERE retired = 0 ORDER BY name').toArray();
      return live.length ? live.map(skill => `- ${skill.name}: ${skill.summary}`).join('\n') : '- none yet';
    },
  };
};
export type OwnerSkills = ReturnType<typeof ownerSkills>;
