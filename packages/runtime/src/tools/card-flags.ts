import { timeSensitiveArgSchema } from '../../../contracts/src/tools/schemas/approvals';
import { toolParameters } from '../../../contracts/src/adapters/llm';

// What a proposing call says about the card it raises rather than about the change: whether the card loses its use when the
// owner decides late. Whether it is time-sensitive is the model's call; no rule here decides it. Like `why`, it is taken off the
// arguments before they are checked, so it is never part of what the owner approves.
export const CARD_FLAG_TOOLS: ReadonlySet<string> = new Set(['propose_calendar_change', 'propose_calendar_plan', 'propose_action', 'propose_google_task_change',
  'send_email', 'send_agent_mail', 'send_message', 'call_mcp_tool', 'propose_standing_grant']);
const TIME_SENSITIVE_PARAMETER = toolParameters(timeSensitiveArgSchema);
export const withCardFlags = (parameters: Record<string, unknown>): Record<string, unknown> => ({
  ...parameters, properties: { ...(parameters.properties as Record<string, unknown> | undefined), time_sensitive: TIME_SENSITIVE_PARAMETER },
});
export const peelCardFlags = (args: unknown): Readonly<{ args: unknown; timeSensitive: boolean }> => {
  if (args === null || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, 'time_sensitive')) return { args, timeSensitive: false };
  const { time_sensitive, ...rest } = args as Record<string, unknown>;
  return { args: rest, timeSensitive: time_sensitive === true };
};

// The card options every proposing tool passes its desk: the call that raised the card, and the flag when the model set it.
export const cardOf = (ctx: Readonly<{ toolCallId?: string; claimedTimeSensitive?: boolean }> | undefined) =>
  ({ call: ctx?.toolCallId, ...(ctx?.claimedTimeSensitive === true ? { timeSensitive: true as const } : {}) });
