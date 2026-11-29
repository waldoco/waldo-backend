import { APP_WELCOME_STAGES_V5, type AppWelcomeBuildV1 } from '../../../contracts/src/app/controls';
import type { ClaimStore } from '../memory/claims';
import { isWelcomeRef, nodeSupports, supportIds } from '../memory/node-sources';

type Sql = Pick<SqlStorage, 'exec'>;
type WelcomeStage = (typeof APP_WELCOME_STAGES_V5)[number];
type StageState = NonNullable<AppWelcomeBuildV1['stages'][WelcomeStage]>;
type Row = Readonly<{ started_at: number; finished_at: number | null; stages_json: string; nodes: number }>;

// The welcome build that earlier releases ran once per owner is retired: nothing starts or advances one. The app still reads
// the row an owner's build left (stage states, times and how many constellations stood, never text), or not_started.
export const welcomeBuild = (sql: Sql) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS welcome_builds (
    id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL, finished_at INTEGER, stages_json TEXT NOT NULL, nodes INTEGER NOT NULL DEFAULT 0)`);
  const read = () => sql.exec<Row>('SELECT started_at, finished_at, stages_json, nodes FROM welcome_builds WHERE id = 1').toArray()[0];
  return {
    // A build an earlier release left building would read building forever, so it is finished once: each stage that never
    // settled reads skipped. True only for the call that finished it; the caller then starts the loop's onboarding run, which
    // carries the owner from here.
    settle(at: number): boolean {
      const run = read();
      if (!run || run.finished_at !== null) return false;
      const stored = JSON.parse(run.stages_json) as Partial<Record<WelcomeStage, Readonly<{ state: StageState }>>>;
      const stages = Object.fromEntries(APP_WELCOME_STAGES_V5.map((stage) => {
        const state = stored[stage]?.state;
        return [stage, { ...stored[stage], state: state === undefined || state === 'pending' || state === 'reading' ? 'skipped' : state }];
      }));
      sql.exec('UPDATE welcome_builds SET stages_json = ?, finished_at = ? WHERE id = 1 AND finished_at IS NULL', JSON.stringify(stages), Math.max(at, run.started_at));
      return true;
    },
    view(): AppWelcomeBuildV1 {
      const run = read();
      if (!run) return { state: 'not_started', started_at: null, finished_at: null, nodes: 0, stages: Object.fromEntries(APP_WELCOME_STAGES_V5.map((stage) => [stage, 'pending'])) as AppWelcomeBuildV1['stages'] };
      // A build begun before a stage existed shows that stage pending: it was never offered.
      const stored = JSON.parse(run.stages_json) as Partial<Record<WelcomeStage, Readonly<{ state: StageState }>>>;
      return {
        state: run.finished_at === null ? 'building' : 'done', started_at: run.started_at, finished_at: run.finished_at, nodes: run.nodes,
        stages: Object.fromEntries(APP_WELCOME_STAGES_V5.map((stage) => [stage, stored[stage]?.state ?? 'pending'])) as AppWelcomeBuildV1['stages'],
      };
    },
  };
};

// The welcome reads a constellation rests on that are still Waldo's read and that no other constellation rests on: they go when
// it goes, and a read another pattern still stands on stays.
export const welcomeSupportIds = (claims: ClaimStore, nodeId: number): number[] => {
  const nodes = claims.nodes(), node = nodes.find((row) => row.id === nodeId);
  if (!node) return [];
  const shared = new Set(nodes.filter((row) => row.id !== nodeId && row.status === 'active').flatMap((row) => supportIds(row)));
  return nodeSupports(claims.allClaims(), node).filter((claim) => isWelcomeRef(claim.source_ref) && claim.origin !== 'owner' && !shared.has(claim.id)).map((claim) => claim.id);
};

// The owner's yes to the node's wording. The notes under it stay as they are: a read of their mail stays Waldo's read.
export const confirmWelcomeNode = (claims: ClaimStore, nodeId: number, at: string, where = 'app:node.confirm'): boolean => claims.confirmNode(nodeId, where, at);

// The owner's correction replaces the node with their words, resting on one owner-stated claim. Waldo's old read is barred and
// its spots recorded as a pattern the owner took away, so no pass writes it back, and the reads only it rested on are handed
// back for the caller to purge outside this transaction.
export const correctWelcomeNode = (claims: ClaimStore, nodeId: number, text: string, at: string, ref = 'owner, app:node.correct'): Readonly<{ purge: number[]; barred: string }> | null => {
  const node = claims.nodes().find((row) => row.id === nodeId && row.status === 'active');
  const words = text.trim();
  if (!node || !words) return null;
  const purge = welcomeSupportIds(claims, nodeId);
  claims.dismiss(node, at);
  claims.add({ kind: 'observation', text: words, source: 'stated', evidence: words, origin: 'owner', source_ref: ref }, at);
  const said = claims.allClaims().filter((claim) => claim.source_ref === ref && claim.text === words).at(-1);
  if (!said) throw new Error('correction not stored');
  claims.saveNode({ id: node.id, domain: node.domain, label: words, summary: words, strength: node.strength, status: 'active', supporting_spots: [said.id] }, at);
  // The owner wrote the new wording, so it is their yes to it; their yes to the old wording goes with the old words.
  claims.dropStatements(node.id);
  claims.confirmNode(node.id, ref.replace(/^owner, /, ''), at);
  claims.barrier(node.label, at);
  return { purge, barred: node.label };
};
