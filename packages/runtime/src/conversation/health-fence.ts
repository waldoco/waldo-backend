import { EXTERNAL_ORIGIN_TOOLS, sanitiseInputSchema, toolError, type LLMToolCall, type LLMToolTurn, type ToolError, type ToolName } from '@waldo/contracts';
import { EGRESS_READ_TOOLS } from '../tools/records';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { toolOfCall } from '../tools/loader';
import { healthFound } from '../scribe/sanitiser';

// The owner's health readings stay in the model's view beside outside content, so a plan can use them. What keeps them in the
// account is this fence: once a request has shown the model both, no call it makes for the rest of the turn may carry
// model-chosen text to a third party. A provider-hosted search runs inside the model's call, reading results and searching
// again with no dispatch in between, so a request that shows a reading offers none (conversation/tool-loop). That is the reads whose arguments leave the account, a browser step (its URL), an MCP
// call, and work handed to a child or a background task, whose brief the model writes. Reads of the owner's own accounts and
// writes into them go on; sends and grants stay on the owner's card as before.
export const HEALTH_FENCED_TOOLS: ReadonlySet<ToolName> = new Set([...EGRESS_READ_TOOLS, 'browse_act', 'call_mcp_tool', 'delegate_task', 'start_task']);

export const HEALTH_FENCE_ERROR: ToolError = toolError(
  'egress_denied',
  "This turn has the owner's health readings beside outside content (an email, a page or a connected tool), so nothing that sends text out of the owner's accounts runs for the rest of it. Nothing was sent.",
  undefined,
  'Answer with what you have. If the owner wants this looked up, they can ask again in a new message.',
);

// A request's own context (its system prompt and conversation) holds a reading when the fence's detector, reading it as
// outside content, finds one (scribe/sanitiser healthFound): the provider sends that context at the turn's starting taint, so
// a number the owner stated in memory or an earlier reply stays in view after outside text arrives. A context too large to
// read at once is read item by item. A payload the schema refuses counts as a reading.
type ContextRead = 'reading' | 'clean' | 'too_big';
const readContext = async (payload: unknown, ctx: Pick<ToolDispatcherContext, 'session' | 'canaryTokens'>): Promise<ContextRead> => {
  const input = sanitiseInputSchema.safeParse({ payload, destination: 'internal_context', source_taint: 'external', canary_tokens: ctx.session?.canary_tokens ?? ctx.canaryTokens });
  if (!input.success) return 'reading';
  const found = healthFound(input.data.payload, input.data.canary_tokens);
  return found === 'too_big' ? 'too_big' : found === 'clean' ? 'clean' : 'reading';
};
export const healthInContext = async (items: readonly unknown[], ctx: Pick<ToolDispatcherContext, 'session' | 'canaryTokens'>): Promise<boolean> => {
  const whole = await readContext(items, ctx);
  if (whole !== 'too_big') return whole === 'reading';
  for (const item of items) if (await readContext([item], ctx) === 'reading') return true;
  return false;
};

// A call is fenced by its own tool, or by the tool a proposal would run once the owner approves it.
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
export const carriesOut = (call: Pick<LLMToolCall, 'name' | 'arguments'>): boolean => HEALTH_FENCED_TOOLS.has(toolOfCall(call) as ToolName);

export const fencedCall = (call: Pick<LLMToolCall, 'name' | 'arguments'>): boolean => {
  const tool = toolOfCall(call);
  if (HEALTH_FENCED_TOOLS.has(tool as ToolName)) return true;
  if (tool !== 'propose_action') return false;
  try {
    const proposed = (JSON.parse(call.arguments) as { tool?: unknown }).tool;
    return typeof proposed === 'string' && HEALTH_FENCED_TOOLS.has(proposed as ToolName);
  } catch { return false; }
};

// An owner-side tool turn holds a reading when the detector finds one the outside-content rules cannot rewrite in place (a
// structured reading, as a health read returns); llm/provider.ts makes the same call per turn.
export const ownerHealthTurn = async (turn: LLMToolTurn, ctx: Pick<ToolDispatcherContext, 'session' | 'canaryTokens'>): Promise<boolean> => {
  if (turn.source_taint === 'external' || (EXTERNAL_ORIGIN_TOOLS as readonly string[]).includes(toolOfCall(turn.call))) return false;
  const input = sanitiseInputSchema.safeParse({
    payload: [{ call: turn.call, output: turn.output }], destination: 'internal_context', source_taint: 'external',
    canary_tokens: ctx.session?.canary_tokens ?? ctx.canaryTokens,
  });
  return !input.success || healthFound(input.data.payload, input.data.canary_tokens) === 'structured';
};
