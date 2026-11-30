import type { ToolName } from '@waldo/contracts';
import { OUTSIDE_TEXT_READS } from '../channels/check-back';
import type { OwnerJobModel } from '../channels/owner-turn-envelope';
import { runRoleOf, runSpec, type RunSpec } from '../conversation/run-spec';
import { numericHealthIn } from '../scribe/sanitiser';

type Sql = Pick<SqlStorage, 'exec'>;

// The tools a loop run starts with: the reads outside text may reach, the proposing tools that raise their own card, and the
// owner's notes, loops and Home card. Through find_tools it reaches the rest; what it may do is checked per call at dispatch.
const LOOP_RUN_TOOLS: readonly ToolName[] = [...new Set<ToolName>([...OUTSIDE_TEXT_READS, 'send_email', 'propose_calendar_change', 'propose_action',
  'close_loop', 'remember', 'open_loop', 'read_notes', 'rewrite_notes', 'write_home_card'])];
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
export const WITHHELD_CHANGE = 'A change whose line held a health reading; it is listed in the app.';
const exists = (sql: Sql, table: string) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", table).one().n > 0;
const topicsOf = (texts: readonly string[]) => [...new Set(texts.map(text => text.trim().toLowerCase()).filter(Boolean))];
export const untoldBook = (sql: Sql) => ({
  read(): readonly Readonly<{ seq: number; line: string }>[] {
    return exists(sql, 'wake_untold') ? sql.exec<{ seq: number; line: string }>('SELECT seq, line FROM wake_untold ORDER BY seq').toArray() : [];
  },
  add(lines: readonly string[]): void {
    sql.exec('CREATE TABLE IF NOT EXISTS wake_untold (seq INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL)');
    for (const line of lines) sql.exec('INSERT INTO wake_untold (line) VALUES (?)', numericHealthIn(line) ? WITHHELD_CHANGE : line);
  },
  // The lines a delivered message carried, up to the last one it read.
  settle(through: number): void { if (exists(sql, 'wake_untold')) sql.exec('DELETE FROM wake_untold WHERE seq <= ?', through); },
});
export const forgetUntold = (sql: Sql, texts: readonly string[]): number => {
  const topics = topicsOf(texts);
  if (!topics.length || !exists(sql, 'wake_untold')) return 0;
  for (const { seq, line } of sql.exec<{ seq: number; line: string }>('SELECT seq, line FROM wake_untold').toArray())
    if (topics.some(topic => line.toLowerCase().includes(topic))) sql.exec('DELETE FROM wake_untold WHERE seq = ?', seq);
  return 0;
};

// The retired general wake left one outcome row per run (wake_outcomes); until those rows are dropped, a forget still reaches
// their reasons: a reason carrying a forgotten text goes, the row stays.
export const forgetWakeReasons = (sql: Sql, texts: readonly string[]): number => {
  const topics = topicsOf(texts);
  if (!topics.length || !exists(sql, 'wake_outcomes')) return 0;
  const carrying = sql.exec<{ id: string; reason: string }>('SELECT id, reason FROM wake_outcomes WHERE reason IS NOT NULL').toArray()
    .filter(row => topics.some(topic => row.reason.toLowerCase().includes(topic)));
  for (const { id } of carrying) sql.exec('UPDATE wake_outcomes SET reason = NULL WHERE id = ?', id);
  return 0;
};
