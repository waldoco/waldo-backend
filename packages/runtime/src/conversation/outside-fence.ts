import { toolError, type LLMToolCall, type ToolError, type ToolName } from '@waldo/contracts';
import { EGRESS_READ_TOOLS } from '../tools/records';
import { toolOfCall } from '../tools/loader';

// The calls that carry model-chosen text out of the owner's accounts: the reads whose arguments leave the account, a browser
// step (its URL), an MCP call, and work handed to a child or a background task, whose brief the model writes.
export const OUTSIDE_FENCED_TOOLS: ReadonlySet<ToolName> = new Set([...EGRESS_READ_TOOLS, 'browse_act', 'call_mcp_tool', 'delegate_task', 'start_task']);

// A run no owner message started has no one to see what it sends out. Once the request a call was written from showed
// outside content (a mail, a page, a connected tool), the same calls are refused for the rest of the run: their arguments could
// carry the owner's data to wherever that content pointed. A run that starts from outside content is fenced from its first
// call. The owner's card stays open: propose_action is not fenced here, so the owner can still approve a fetch themselves.
export const OUTSIDE_EGRESS_ERROR: ToolError = toolError(
  'egress_denied',
  "This run started on its own and has read outside content (an email, a page or a connected tool), so nothing that sends text out of the owner's accounts runs for the rest of it. Nothing was sent.",
  undefined,
  'Finish from what you have. If more is needed, say so in your note to the owner, or put it on their card with propose_action.',
);
export const carriesOut = (call: Pick<LLMToolCall, 'name' | 'arguments'>): boolean => OUTSIDE_FENCED_TOOLS.has(toolOfCall(call) as ToolName);
