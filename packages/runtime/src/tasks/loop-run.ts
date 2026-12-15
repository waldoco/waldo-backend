import type { ToolName } from '@waldo/contracts';
import { OUTSIDE_TEXT_READS } from '../channels/check-back';
import type { OwnerJobModel } from '../channels/owner-turn-envelope';
import { runRoleOf, runSpec, type RunSpec } from '../conversation/run-spec';
import { holdsIn } from '../memory/forget-guard';

type Sql = Pick<SqlStorage, 'exec'>;

// The tools a loop run starts with: the reads outside text may reach, the proposing tools that raise their own card, and the
// owner's notes, loops and Home card. Through find_tools it reaches the rest; what it may do is checked per call at dispatch.
const LOOP_RUN_TOOLS: readonly ToolName[] = [...new Set<ToolName>([...OUTSIDE_TEXT_READS, 'send_email', 'propose_calendar_change', 'propose_action',
  'close_loop', 'list_loops', 'told_today', 'remember', 'open_loop', 'read_notes', 'rewrite_notes', 'memory_files', 'write_home_card', 'record_check_up'])];
// UNDOABLE_INWARD: a run may also set a reminder, which the owner can undo.
export const loopRunTools = (undoable: boolean): readonly ToolName[] => (undoable ? [...LOOP_RUN_TOOLS, 'set_reminder'] : LOOP_RUN_TOOLS);

// The model role a loop run uses is configuration (WAKE_MODEL_LOOK). plans and chat both run on the chat model (plans at the
// planning effort); auxiliary is the small model. Unset or unknown, plans.
const ROLES: Readonly<Record<string, OwnerJobModel>> = { plans: 'plans', decides: 'decides', chat: true, auxiliary: false };
export const loopRunRole = (raw: string | undefined): OwnerJobModel => (raw !== undefined && Object.hasOwn(ROLES, raw) ? ROLES[raw]! : 'plans');

// A loop run: Waldo-first, over outside facts, with the loop's tools and the task tools that hand long work to a worker. The
// lease scope is its currentness check, so an owner's message fences it at its next safe point.
export const loopRunSpec = (run: Readonly<{ trace: string; conversationRef: string; text: string; context?: string; current: () => Promise<void>; undoable: boolean; role: string | undefined }>): RunSpec => runSpec({
  kind: 'loop', id: run.trace, owner: { conversationRef: run.conversationRef }, input: { said: run.text, ...(run.context ? { context: run.context } : {}) },
  tools: { names: [...loopRunTools(run.undoable), 'start_task', 'check_task', 'cancel_task', 'request_phone_sync'] },
  authority: { taint: 'external', current: run.current }, model: { role: runRoleOf(loopRunRole(run.role)) }, waldoFirst: true,
});

// The changes the owner has not been told yet, one row each in a lazy owner-object table (wake_untold), appended and settled by
// sequence so a run never drops or repeats a line another wrote meanwhile. A line holding a health reading is kept as a fixed
// line instead; a forget removes any line carrying what it forgets.
const exists = (sql: Sql, table: string) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", table).one().n > 0;
const topicsOf = (texts: readonly string[]) => [...new Set(texts.map(text => text.trim()).filter(Boolean))];
// wake_unreached holds, the same way, what runs said while no surface reached the owner, until a run is shown it again.
export type LineBook = Readonly<{ read(): readonly Readonly<{ seq: number; line: string }>[]; add(lines: readonly string[]): void; settle(through: number): void }>;
const CREATE = {
  wake_untold: 'CREATE TABLE IF NOT EXISTS wake_untold (seq INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL)',
  wake_unreached: 'CREATE TABLE IF NOT EXISTS wake_unreached (seq INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL)',
} as const;
export const untoldBook = (sql: Sql, table: keyof typeof CREATE = 'wake_untold'): LineBook => ({
  read() {
    return exists(sql, table) ? sql.exec<{ seq: number; line: string }>(`SELECT seq, line FROM ${table} ORDER BY seq`).toArray() : [];
  },
  add(lines) {
    sql.exec(CREATE[table]);
    for (const line of lines) sql.exec(`INSERT INTO ${table} (line) VALUES (?)`, line);
  },
  // The lines a delivered message carried, or a run was shown, up to the last one it read.
  settle(through) { if (exists(sql, table)) sql.exec(`DELETE FROM ${table} WHERE seq <= ?`, through); },
});
// What a scheduled job would have said while no surface reached the owner: when it came due and who set it, for the first run
// once a surface returns to send or let go (one-loop.ts). Anything not set by the owner is Waldo's own.
const KEPT_FROM: Readonly<Record<string, string>> = { reminder: 'a reminder the owner asked for', standing_order: 'a standing order the owner set', retry_turn: 'an answer to the owner\'s message', task_report: 'a task\'s report' };
export const keptLine = (job: string | undefined, due: string, zone: string, text: string): string => `Came due ${due} (${zone}), ${(job && KEPT_FROM[job]) ?? 'Waldo\'s own message'}:\n${text}`;
// The id a kept message answers in place of an app row's, so the job's run says it was kept rather than sent.
export const KEPT_PREFIX = 'kept-';
export const keptUnsent = (ack: unknown): boolean => { const id = (ack as { app_row_id?: unknown } | null)?.app_row_id; return typeof id === 'string' && id.startsWith(KEPT_PREFIX); };
// What an owner's own turn was shown of the kept lines settles once that turn's reply is out (answered, or frozen for its
// outbox); a turn that fails, or answers only with the floor's retry promise, leaves them for the next run.
export const keptForTurns = (sql: Sql) => {
  const book = untoldBook(sql, 'wake_unreached');
  let shown = 0;
  return {
    read: (): readonly string[] => { const kept = book.read(); shown = kept.at(-1)?.seq ?? 0; return kept.map(row => row.line); },
    floored: () => { shown = 0; },
    around: <L extends { handle(turn: never): Promise<string> }>(listener: L): L => {
      const handle = listener.handle.bind(listener) as (turn: never) => Promise<string>;
      listener.handle = (async (turn: never) => {
        shown = 0;
        const outcome = await handle(turn);
        if (shown && (outcome === 'answered' || outcome === 'queued')) book.settle(shown);
        return outcome;
      }) as L['handle'];
      return listener;
    },
  };
};
export const forgetUntold = (sql: Sql, texts: readonly string[], table: keyof typeof CREATE = 'wake_untold'): number => {
  const topics = topicsOf(texts);
  if (!topics.length || !exists(sql, table)) return 0;
  for (const { seq, line } of sql.exec<{ seq: number; line: string }>(`SELECT seq, line FROM ${table}`).toArray())
    if (holdsIn(topics)(line)) sql.exec(`DELETE FROM ${table} WHERE seq = ?`, seq);
  return 0;
};

// The retired general wake left one outcome row per run (wake_outcomes); until those rows are dropped, a forget still reaches
// their reasons: a reason carrying a forgotten text goes, the row stays.
export const forgetWakeReasons = (sql: Sql, texts: readonly string[]): number => {
  const topics = topicsOf(texts);
  if (!topics.length || !exists(sql, 'wake_outcomes')) return 0;
  const carrying = sql.exec<{ id: string; reason: string }>('SELECT id, reason FROM wake_outcomes WHERE reason IS NOT NULL').toArray()
    .filter(row => holdsIn(topics)(row.reason));
  for (const { id } of carrying) sql.exec('UPDATE wake_outcomes SET reason = NULL WHERE id = ?', id);
  return 0;
};
