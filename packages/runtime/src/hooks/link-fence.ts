import { taskProfileSchema, type ToolName } from '@waldo/contracts';
import { holdsEgress, TASK_PROFILE_SPECS } from '../tasks/profile-tools';

// The link fence, for a run that holds a stranger's words: a page opens only from a link that stands word for word somewhere
// in the run (the link in the mail, a search result, a link the owner sent), because a link Waldo put together can carry the
// owner's data to wherever a stranger's text pointed. Search queries still run. Work handed on with a brief the model wrote
// and a way to the web (a child, a task whose worker reaches the web) goes on the owner's card. A steer needs no card: its
// handler takes the web from the task.
export type LinkFenceContext = Readonly<{
  // Whether a stranger's words are anywhere in this run: the host's provenance fact, never an authority gate.
  strangerContentInRun?: () => boolean;
  // Whether a text stands word for word in what the run has read or in the owner's message. Unwired, nothing does.
  inContext?: (text: string) => boolean;
  // A task worker's reach was settled when its job started, so the fence does not apply to its calls.
  taskWorker?: boolean;
  runOrigin?: unknown;
  // WALDO_LINK_FENCE "0": the fence is off and every call goes on as the rest of the gate allows.
  linkFenceOff?: boolean;
}>;

export const REACHES_OUT: ReadonlySet<ToolName> = new Set(['browse_page', 'browse_act', 'start_task', 'delegate_task']);
// Every link a browser call goes to: a page's url, a typed browser step's goto, and an untyped step's url. A typed step's own
// url must be the task's current page (tools/live/browser-task), so it carries nothing new.
const linksOf = (tool: ToolName, args: unknown): readonly unknown[] => {
  const record = typeof args === 'object' && args !== null ? args as { url?: unknown; command?: { operation?: unknown; url?: unknown } } : {};
  if (tool === 'browse_page') return [record.url];
  if (tool !== 'browse_act') return [];
  if (record.command === undefined) return [record.url];
  return record.command.operation === 'goto' ? [record.command.url] : [];
};
export const unseenLink = (tool: ToolName, args: unknown, ctx: LinkFenceContext): boolean =>
  ctx.linkFenceOff !== true && ctx.taskWorker !== true && linksOf(tool, args).some((link) => !(typeof link === 'string' && ctx.inContext?.(link) === true));
export const webTask = (tool: ToolName, args: unknown): boolean => {
  if (tool !== 'start_task') return false;
  const profile = taskProfileSchema.safeParse(typeof args === 'object' && args !== null ? (args as { profile?: unknown }).profile : undefined);
  return !profile.success || holdsEgress(TASK_PROFILE_SPECS[profile.data].tools);
};
const reachesOut = (tool: ToolName, args: unknown, ctx: LinkFenceContext): boolean =>
  ctx.linkFenceOff !== true && ctx.taskWorker !== true && (tool === 'delegate_task' || webTask(tool, args) || unseenLink(tool, args, ctx));

// A call the fence stops in a run the taint gate already holds as over outside content. Where the host says no stranger's
// words are in the run, it opens what it likes.
export const linkFenced = (tool: ToolName, args: unknown, ctx: LinkFenceContext): boolean =>
  (ctx.strangerContentInRun?.() ?? true) && reachesOut(tool, args, ctx);
// A call the fence stops in a run the taint gate does not otherwise hold. Until the host names the run's provenance, a run
// Waldo started holds the fence whatever it has read: no owner is in it, and a line it was steered by may be a stranger's.
export const strangerRunReachesOut = (tool: ToolName, args: unknown, ctx: LinkFenceContext): boolean =>
  (ctx.strangerContentInRun?.() ?? ctx.runOrigin === 'waldo') && reachesOut(tool, args, ctx);

export const TAINT_OUTSIDE_LINK_REASON = 'external-tainted call opens a link not seen word for word';
export const TAINT_OUTSIDE_LINK_CAUSE = 'This turn read outside content, and this link is not word for word in what it read or in the owner\'s message, so it was not opened. Open a link exactly as it appears there; for a link you put together, call propose_action with this exact call and the owner gets a card.';
export const TAINT_WEB_TASK_REASON = 'external-tainted background task can reach the web';
export const TAINT_WEB_TASK_CAUSE = 'This turn read outside content, so a task whose worker can reach the web needs the owner\'s card: you wrote its brief, and a worker could carry the owner\'s data to wherever that content pointed. A task with profile private (the owner\'s mail, calendar and files, no web) starts at once; otherwise call propose_action with this exact call and the owner gets a card.';
