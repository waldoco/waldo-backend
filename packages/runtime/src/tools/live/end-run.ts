import { endRunArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, type EndRunArgs, type EndRunResult, type ToolHandler } from '@waldo/contracts';
import type { ToolDispatcherContext } from '../dispatcher';

const DESCRIPTION = 'End this run (a reminder, a check-back, a card, an update, a task\'s result or a loop run that Waldo started) and say how: send or ask_owner with the message the owner gets, follow_up once you have set what brings it back (until: a local time to run again), or nothing_to_send. Only the message is sent. timers set follow-ups or move or skip the day\'s runs; safety marks a message for an owner who may harm themselves or be in a medical emergency. reason (up to 2,000 characters) is the run\'s own record. Nothing runs after it.';

// The tool loop ends the run on a successful call (conversation/run-end); the handler only confirms the end it was given.
export const endRunHandler: ToolHandler<EndRunArgs, EndRunResult, ToolDispatcherContext> = {
  name: 'end_run',
  description: DESCRIPTION,
  schema: endRunArgsSchema,
  trigger_allowlist: triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes('end_run')),
  autonomy_gated: false,
  async handle(args) {
    return { ok: true, data: { ended: true, outcome: args.outcome }, source_taint: null };
  },
};
