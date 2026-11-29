// The life model (ONE_LOOP): one per owner, in the owner object's SQLite, written only by the brain. Task workers propose;
// the brain applies each proposal once through apply(). Waldo may revise or retire its own entries as evidence changes; an
// entry the owner set or corrected is locked against Waldo. Every change appends a history row, so nothing is lost.
// Synced wearable readings never land here: they are read live from the health plane.

type Sql = Pick<SqlStorage, 'exec'>;

export const LIFE_KINDS = ['profile', 'people', 'projects', 'spots', 'constellation', 'health'] as const;
export type LifeKind = (typeof LIFE_KINDS)[number];
export const HEALTH_DEPARTMENTS = ['sleep', 'recovery', 'load', 'circadian', 'mind', 'nutrition_body', 'conditions_goals'] as const;
export type HealthDepartment = (typeof HEALTH_DEPARTMENTS)[number];
export type SetBy = 'waldo' | 'owner';
export type LifeStatus = 'active' | 'retired';

export type LifeEntry = Readonly<{
  id: string; kind: LifeKind; department: HealthDepartment | null; claim: string; evidence: readonly string[];
  confidence: number; last_checked_at: number; status: LifeStatus; set_by: SetBy; locked: boolean; revision: number;
}>;

export type LifeProposal =
  | Readonly<{ op: 'add'; kind: LifeKind; department?: HealthDepartment; claim: string; evidence: readonly string[]; confidence: number }>
  | Readonly<{ op: 'revise'; id: string; claim?: string; evidence?: readonly string[]; confidence?: number }>
  | Readonly<{ op: 'retire'; id: string; reason: string }>
  | Readonly<{ op: 'confirm'; id: string; evidence?: readonly string[] }>;

// external: the proposal was drawn from content outside the owner's own words and people (a stranger's mail, a web page).
export type ApplyContext = Readonly<{ by: SetBy; external: boolean; now: number; newId: () => string }>;
export type ApplyResult =
  | Readonly<{ ok: true; id: string; revision: number }>
  | Readonly<{ ok: false; reason: 'not_found' | 'locked' | 'invalid' | 'health_number' }>;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS life_entries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('profile','people','projects','spots','constellation','health')),
    department TEXT,
    claim TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    last_checked_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','retired')),
    set_by TEXT NOT NULL CHECK (set_by IN ('waldo','owner')),
    locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0,1)),
    revision INTEGER NOT NULL DEFAULT 1,
    CHECK ((kind = 'health') = (department IS NOT NULL))
  )`,
  `CREATE TABLE IF NOT EXISTS life_entry_history (
    entry_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    op TEXT NOT NULL,
    claim TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    confidence REAL NOT NULL,
    status TEXT NOT NULL,
    set_by TEXT NOT NULL,
    reason TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (entry_id, revision)
  )`,
];

type Row = { id: string; kind: LifeKind; department: HealthDepartment | null; claim: string; evidence_json: string; confidence: number; last_checked_at: number; status: LifeStatus; set_by: SetBy; locked: number; revision: number };
const toEntry = (row: Row): LifeEntry => ({ ...row, evidence: JSON.parse(row.evidence_json) as string[], locked: row.locked === 1 });
const MAX_CLAIM = 1_000;
const validClaim = (claim: string) => claim.trim().length > 0 && claim.length <= MAX_CLAIM;
const validConfidence = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;

// The one deterministic rule here is a safety fence, not a judgment: a health entry carries a number only when the owner said it
// themself (a stated reading or goal, CLAUDE.md sensitive chat). Waldo never writes one, so a synced reading paraphrased from a
// health read never lands in memory, and nothing from outside content does.
const carriesNumber = (text: string) => /\p{Nd}/u.test(text);
const numberRefused = (ctx: ApplyContext, claim: string) => (ctx.by !== 'owner' || ctx.external) && carriesNumber(claim);

export const lifeModel = (sql: Sql) => {
  for (const statement of SCHEMA) sql.exec(statement);
  const get = (id: string): LifeEntry | null => {
    const row = sql.exec<Row>('SELECT * FROM life_entries WHERE id = ?', id).toArray()[0];
    return row ? toEntry(row) : null;
  };
  const record = (entry: LifeEntry, op: string, at: number, reason: string | null) => {
    sql.exec('INSERT INTO life_entry_history (entry_id, revision, op, claim, evidence_json, confidence, status, set_by, reason, at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      entry.id, entry.revision, op, entry.claim, JSON.stringify(entry.evidence), entry.confidence, entry.status, entry.set_by, reason, at);
  };
  const write = (entry: LifeEntry, op: string, at: number, reason: string | null = null) => {
    sql.exec(`INSERT INTO life_entries (id, kind, department, claim, evidence_json, confidence, last_checked_at, status, set_by, locked, revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET claim = excluded.claim, evidence_json = excluded.evidence_json,
      confidence = excluded.confidence, last_checked_at = excluded.last_checked_at, status = excluded.status, set_by = excluded.set_by,
      locked = excluded.locked, revision = excluded.revision`,
      entry.id, entry.kind, entry.department, entry.claim, JSON.stringify(entry.evidence), entry.confidence, entry.last_checked_at, entry.status, entry.set_by, entry.locked ? 1 : 0, entry.revision);
    record(entry, op, at, reason);
    return { ok: true as const, id: entry.id, revision: entry.revision };
  };

  const apply = (proposal: LifeProposal, ctx: ApplyContext): ApplyResult => {
    if (proposal.op === 'add') {
      if (!validClaim(proposal.claim) || !validConfidence(proposal.confidence)) return { ok: false, reason: 'invalid' };
      if ((proposal.kind === 'health') !== (proposal.department !== undefined)) return { ok: false, reason: 'invalid' };
      if (proposal.kind === 'health' && numberRefused(ctx, proposal.claim)) return { ok: false, reason: 'health_number' };
      return write({
        id: ctx.newId(), kind: proposal.kind, department: proposal.department ?? null, claim: proposal.claim, evidence: proposal.evidence,
        confidence: proposal.confidence, last_checked_at: ctx.now, status: 'active', set_by: ctx.by, locked: ctx.by === 'owner', revision: 1,
      }, 'add', ctx.now);
    }
    const current = get(proposal.id);
    if (current === null) return { ok: false, reason: 'not_found' };
    // An owner's correction wins over Waldo's inference: Waldo cannot change, retire or even re-confirm a locked entry.
    if (current.locked && ctx.by === 'waldo') return { ok: false, reason: 'locked' };
    const next = { ...current, revision: current.revision + 1, last_checked_at: ctx.now, set_by: ctx.by, locked: current.locked || ctx.by === 'owner' };
    if (proposal.op === 'retire') return write({ ...next, status: 'retired' }, 'retire', ctx.now, proposal.reason);
    if (proposal.op === 'confirm') return write({ ...next, set_by: current.set_by, evidence: [...current.evidence, ...(proposal.evidence ?? [])] }, 'confirm', ctx.now);
    const claim = proposal.claim ?? current.claim;
    const confidence = proposal.confidence ?? current.confidence;
    if (!validClaim(claim) || !validConfidence(confidence)) return { ok: false, reason: 'invalid' };
    if (current.kind === 'health' && proposal.claim !== undefined && numberRefused(ctx, proposal.claim)) return { ok: false, reason: 'health_number' };
    return write({ ...next, claim, confidence, evidence: proposal.evidence ?? current.evidence, status: 'active' }, 'revise', ctx.now);
  };

  return {
    apply,
    get,
    active: (kind?: LifeKind): readonly LifeEntry[] =>
      sql.exec<Row>(`SELECT * FROM life_entries WHERE status = 'active'${kind ? ' AND kind = ?' : ''} ORDER BY kind, last_checked_at DESC`, ...(kind ? [kind] : [])).toArray().map(toEntry),
    history: (id: string) => sql.exec<{ revision: number; op: string; claim: string; set_by: SetBy; reason: string | null; at: number }>(
      'SELECT revision, op, claim, set_by, reason, at FROM life_entry_history WHERE entry_id = ? ORDER BY revision', id).toArray(),
    // Counts per kind, the standing file's inventory line: the model reads entries with the life-model tool.
    counts: (): Readonly<Partial<Record<LifeKind, number>>> =>
      Object.fromEntries(sql.exec<{ kind: LifeKind; n: number }>("SELECT kind, COUNT(*) AS n FROM life_entries WHERE status = 'active' GROUP BY kind").toArray().map(row => [row.kind, row.n])),
  };
};
export type LifeModel = ReturnType<typeof lifeModel>;

// The standing summary every run sees: the owner's own entries first, then Waldo's most confident, cut to a budget.
export const lifeSummary = (model: LifeModel, maxEntries = 40): string => {
  const entries = [...model.active()].sort((a, b) => Number(b.set_by === 'owner') - Number(a.set_by === 'owner') || b.confidence - a.confidence).slice(0, maxEntries);
  if (entries.length === 0) return 'Life model: nothing yet.';
  return ['Life model (read more with read_life_model):', ...entries.map(entry =>
    `- [${entry.kind}${entry.department ? `/${entry.department}` : ''}] ${entry.claim} (${entry.set_by === 'owner' ? 'owner said' : `Waldo, confidence ${entry.confidence.toFixed(1)}`}; id ${entry.id})`)].join('\n');
};
