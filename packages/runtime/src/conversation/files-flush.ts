import type { LLMTool, LLMToolTurn } from '@waldo/contracts';
import type { DispatchToolOptions, ToolDispatcherContext } from '../tools/dispatcher';
import { runToolLoop, type ToolLoopStep } from './tool-loop';

// Before a span leaves the model's window, the model reads it with the memory_files tool alone and keeps in the files what
// it judges worth keeping (MEMORY_FILES_FLUSH). The run is its own: its turn id is the write's run_id, and a span that may
// carry outside text marks what it writes as outside. A step that throws reaches the caller, which defers the compaction.
const FLUSH_ROUNDS = 8;
export const flushToMemoryFiles = async (input: Readonly<{
  handler: DispatchToolOptions<ToolDispatcherContext>['handlers'][number];
  ctx: ToolDispatcherContext;
  outside: boolean;
  step: (tools: readonly LLMTool[] | undefined, turns: readonly LLMToolTurn[]) => ReturnType<ToolLoopStep>;
}>): Promise<void> => {
  await runToolLoop({
    handlers: [input.handler],
    ctx: { ...input.ctx, ...(input.outside ? { carriedOutside: true } : {}) },
    maxSteps: FLUSH_ROUNDS,
    step: (tools, turns) => input.step(tools, turns),
  });
};
