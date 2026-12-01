import { toolError, type ToolError, type ToolName } from '@waldo/contracts';
import { END_RUN_TOOL } from '../conversation/run-end';
import { toolsWhere } from './records';

// What a run may do and send follows two facts that can differ. Its mark (toolArgSourceTaint) says whether it has read text
// someone else wrote. Its authority class (runOrigin 'external') is that of a run over outside content, held from its start
// for every run Waldo starts whose prompt the caller could not vouch for, and also for one whose mark only follows its reads.
// Either one makes the taint gate card its changes and fences what it sends out; only the mark is recorded on what it writes.
export const actsOnOutside = (ctx: Readonly<{ toolArgSourceTaint?: unknown; runOrigin?: unknown }> | undefined): boolean =>
  ctx?.toolArgSourceTaint === 'external' || ctx?.runOrigin === 'external';

// What this run is, for the tools that only some runs may use. Every run is shown the same catalogue, so these are checked
// on each call, a direct one or through use_tool alike, before the tool runs. ownerTurn: a turn the owner's own message
// started, or a late answer to one. chat: the owner's live conversation turn. memoryWrites: the run may change memory: an
// owner turn's own setting, or a run Waldo started for a job while no owner turn is active, and never a capture probe (its
// suppressMemory). workspaceOpen: a live owner run scope holds the workspace. longToTask: long tools run as background tasks
// here. A capture probe's other confinement is not a fact here: its handler set stays stripped of PROBE_STRIPPED_TOOLS.
export type RunToolFacts = Readonly<{ ownerTurn: boolean; chat: boolean; memoryWrites: boolean; workspaceOpen: boolean; longToTask: boolean }>;
// The facts of a run that stated none: no owner, no chat, no memory writes, no workspace, long tools only as tasks.
export const STRICTEST_RUN: RunToolFacts = Object.freeze({ ownerTurn: false, chat: false, memoryWrites: false, workspaceOpen: false, longToTask: true });
// A task worker's step, run by the brain for the worker: no owner, no chat, no memory (workers hold none), inside its job's
// run scope, and itself the background task.
export const TASK_STEP_RUN: RunToolFacts = Object.freeze({ ownerTurn: false, chat: false, memoryWrites: false, workspaceOpen: true, longToTask: false });
// An approved card's replay: the owner's tap on that exact call is their word, and it runs under the replay job's own scope.
export const APPROVED_REPLAY_RUN: RunToolFacts = Object.freeze({ ownerTurn: true, chat: false, memoryWrites: true, workspaceOpen: true, longToTask: false });
// What a run the owner's turn or Waldo started is, from what the responder knows of it.
export const ownerRunFacts = (run: Readonly<{ ownerTurn: boolean; chat: boolean; ownerMemoryWrites?: boolean; jobRun: boolean; runScope: boolean; asyncTools: boolean; probeSuppressesMemory: boolean }>): RunToolFacts => ({
  ownerTurn: run.ownerTurn,
  chat: run.chat,
  memoryWrites: !run.probeSuppressesMemory && (run.ownerTurn ? run.ownerMemoryWrites !== false : !run.chat && run.jobRun),
  workspaceOpen: run.chat || run.ownerTurn || run.runScope,
  longToTask: run.asyncTools,
});
const OWNER_WORD = toolsWhere((record) => record.ownerWord === true);
const WORKSPACE = toolsWhere((record) => record.brain === 'workspace');
const LONG = toolsWhere((record) => record.long);
export const runToolRefusal = (tool: ToolName, run: RunToolFacts): ToolError | null => {
  if (OWNER_WORD.has(tool) && !run.ownerTurn) return toolError('needs_owner_word');
  if (tool === END_RUN_TOOL && run.chat) return toolError('not_in_chat');
  if (WORKSPACE.has(tool) && !run.workspaceOpen) return toolError('workspace_closed');
  if (LONG.has(tool) && run.longToTask) return toolError('use_start_task');
  if ((tool === 'remember' || tool === 'forget_memory') && (!run.memoryWrites || (tool === 'forget_memory' && !run.ownerTurn))) return toolError('memory_writes_off');
  return null;
};
