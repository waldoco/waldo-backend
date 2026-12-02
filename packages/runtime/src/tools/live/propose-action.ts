import { ownerEffectOperationRef } from '../../channels/owner-effect-ledger';
import {
  TOOL_PERMISSIONS, buildSessionState, proposeActionArgsSchema, toolNameSchema, triggerTypeSchema,
  type CloseLoopArgs, type ProposeActionArgs, type ToolHandler, type ToolName, type ToolResult,
} from '@waldo/contracts';
import type { z } from 'zod';
import type { RunEffectScope } from '../../channels/run-effect-scope';
import { callWhy, type ProposeOptions, type CardPlacement, type TaintedActionOutcome, type TaintedActionProposal } from '../../channels/approvals';
import { proposalStatus } from '../../channels/approval-status';
import { actsOnOutside, APPROVED_REPLAY_RUN } from '../run-authority';
import { deletionNeedsCard, TAINT_REFUSED_CAUSE, TOOL_ARG_SCHEMAS, taintedCallNeedsOwnerApproval, taintedCallRefused } from '../../hooks/registry';
import { argumentDigest, dispatchTool, type DispatchToolOptions, type ToolDispatcherContext } from '../dispatcher';
import { TOOL_RECORDS } from '../records';

export type TaintedActionDesk = Readonly<{
  proposeTaintedAction(proposal: TaintedActionProposal, options?: Pick<ProposeOptions, 'why' | 'call'>): Promise<string>;
  placement?(id: string): CardPlacement;
  waitingTaintedActions?(tool: string): readonly Readonly<{ approval_id: string; args: Readonly<Record<string, unknown>> }>[];
}>;

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes(name));

// The owner-confirm route the taint gate points at (ADR-0049). The handler only freezes the call: the tool, its
// arguments validated against that tool's own schema, and their digest, on a card. Nothing runs here; the approval
// replays exactly the frozen call once, through the same dispatcher and hooks as a turn.
// What the host can do with an approved call: replayable names the tools an approval can run, and raisesOwnCard the
// ones whose handler only raises the owner's card (send_message), which the model calls directly instead.
// A proposal for any other tool is refused here, so the owner is never shown a card that cannot run.
// claims reads the owner's memory, so a forget card can show what each id removes; loop reads the loop an id names, so a
// close card names the loop it closes.
export type ProposeActionHost = Readonly<{
  replayable?(tool: ToolName): boolean;
  raisesOwnCard?(tool: ToolName): boolean;
  claims?(): readonly Readonly<{ id: number; text: string }>[];
  loop?(id: string): Readonly<{ title: string; due: string | null; status: string }> | undefined;
}>;
// The host's answers read from its own handler set: an approval runs a tool the host holds unless its handler needs the
// live turn that called it, which has ended by the time the owner taps.
export const replayHost = (handlers: () => readonly Pick<ToolHandler<never, unknown, ToolDispatcherContext>, 'name' | 'proposal_only' | 'turn_bound'>[]): Pick<ProposeActionHost, 'replayable' | 'raisesOwnCard'> => ({
  replayable: tool => handlers().some(handler => handler.name === tool && handler.turn_bound !== true),
  raisesOwnCard: tool => handlers().some(handler => handler.name === tool && handler.proposal_only === true),
});
// A forget card lists every memory it removes, so the owner can read it before approving.
export const FORGET_CARD_MAX_IDS = 20;
const PREVIEW_CHARS = 200;

export const proposeActionHandler = (desk: TaintedActionDesk, host: ProposeActionHost = {}): ToolHandler<ProposeActionArgs, unknown, ToolDispatcherContext> => ({
  name: 'propose_action',
  description: 'Ask the owner to approve one tool call the host holds for their yes: after you flagged stranger content, or when a call came back needing a card (an action, or a change such as a reminder, loop, background task, standing order or setting, a health log, a file or document, or a forget by memory ids). Give the exact tool name and arguments you would have passed it; the owner gets a card showing both, and on approval that call runs once. Nothing runs until they approve.',
  schema: proposeActionArgsSchema,
  trigger_allowlist: allowlist('propose_action'),
  autonomy_gated: false,
  mutates_state: true,
  handle: async (args: ProposeActionArgs, ctx: ToolDispatcherContext): Promise<ToolResult<unknown>> => {
    // The card is the route for a run the model flagged for stranger content, and for a deletion the owner did not ask for in
    // their own words (deletionNeedsCard); any other run calls the tool.
    const tool = toolNameSchema.safeParse(args.tool);
    if (!tool.success) return { ok: false, error: `No tool is named ${args.tool}; propose one of the tools you were offered.`, code: 'invalid_args' };
    if (!actsOnOutside(ctx) && !deletionNeedsCard(tool.data, args.args, ctx)) return { ok: false, error: 'You have not flagged stranger content in this run, so no approval card is needed; call the tool directly.', code: 'rejected' };
    if (taintedCallRefused(tool.data, 'external')) return { ok: false, error: `${tool.data} is never put on a card. ${TAINT_REFUSED_CAUSE}`, code: 'rejected' };
    // The same law and loop read as the autonomy gate, so "call it directly" holds exactly when the direct call is admitted. A
    // call that only narrows runs directly where the turn holds its tool; a turn that does not (a job on outside text) may
    // still put it on the owner's card.
    const record = TOOL_RECORDS[tool.data].tainted;
    const narrows = record !== undefined && 'exempt' in record && record.exempt === 'narrows';
    // A change that could go ahead because it can be undone (UNDOABLE_INWARD) may still go on the card when the run would rather ask.
    const undoable = (ctx as { undoableInward?: unknown } | undefined)?.undoableInward === true && record !== undefined && 'exempt' in record && record.undo !== undefined;
    if (!narrows && !undoable && !(await taintedCallNeedsOwnerApproval(tool.data, 'external', args.args, ctx))) return { ok: false, error: `${tool.data} needs no approval; call it directly.`, code: 'rejected' };
    if (host.raisesOwnCard?.(tool.data) === true) return { ok: false, error: `${tool.data} already asks the owner on its own card; call it directly.`, code: 'rejected' };
    // use_mac admits only an untainted owner turn by its own law, so an approved replay could never run it.
    if (tool.data === 'use_mac' || host.replayable?.(tool.data) === false) {
      return { ok: false, error: `${tool.data} cannot run from an approval on this Waldo, so no card was made. Tell the owner what you would do; they can do it themselves or ask you in a message of their own.`, code: 'rejected' };
    }
    const schema = TOOL_ARG_SCHEMAS[tool.data] as z.ZodType | undefined;
    if (schema === undefined) return { ok: false, error: `${tool.data} cannot be proposed on this Waldo.`, code: 'not_found' };
    const parsed = schema.safeParse(args.args);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
      return { ok: false, error: `The args do not match ${tool.data}'s schema: ${issues}.`, code: 'invalid_args' };
    }
    const frozen = parsed.data as Record<string, unknown>;
    // A topic or span selects by matching the owner's message, and outside text can name any fragment of it (one letter
    // selects everything); an import source selects every claim from that export. Ids are what the owner can check on the
    // card, and the replay admits only those.
    // A person selects every claim about them, so it is the owner's to name in a message of their own.
    if (tool.data === 'forget_memory' && (frozen.claim_ids === undefined || frozen.topic !== undefined || frozen.source !== undefined || frozen.import_source !== undefined || frozen.person !== undefined)) {
      return { ok: false, error: 'After reading outside content, a forget goes to the owner only by memory ids. Call read_memory to find the claims to remove, then propose forget_memory with their claim_ids and a scope_note, without topic, source, import_source or person. To forget a whole import or a whole person, the owner asks for it in a message of their own.', code: 'rejected' };
    }
    let preview: readonly string[] | undefined;
    if (tool.data === 'forget_memory' && host.claims) {
      const ids = frozen.claim_ids as readonly number[];
      if (ids.length > FORGET_CARD_MAX_IDS) return { ok: false, error: `A forget card lists at most ${FORGET_CARD_MAX_IDS} memories so the owner can read each one. Propose the ${FORGET_CARD_MAX_IDS} that matter most, or ask the owner to forget the rest in their own words.`, code: 'invalid_args' };
      const known = new Map(host.claims().map((claim) => [claim.id, claim.text]));
      const unknown = ids.filter((id) => !known.has(id));
      if (unknown.length) return { ok: false, error: `Memory has nothing with the id${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. Call read_memory and propose only ids it lists.`, code: 'invalid_args' };
      preview = ids.map((id) => { const text = known.get(id)!; return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 3)}...` : text; });
    }
    // The reasoning is the model's and can name any loop; the card names the one this id closes, from the store.
    if (tool.data === 'close_loop' && host.loop) {
      const { id, outcome } = frozen as CloseLoopArgs;
      const loop = host.loop(id);
      if (loop === undefined) return { ok: false, error: `There is no loop with the id ${id} that this turn can close. Propose close_loop only with an id from the open loops listed in this turn.`, code: 'invalid_args' };
      if (loop.status !== 'open') return { ok: false, error: `Loop ${id} is already closed (${loop.status}), so there is nothing to ask the owner. If you meant another loop, propose it with an id from the open loops listed in this turn.`, code: 'rejected' };
      preview = [`${loop.title}${loop.due ? ` (due ${loop.due.replace('T', ' ')})` : ''}, as ${outcome}`];
    }
    // A check-back runs every 4 hours and a card lasts 12, so the same close is asked again while its card waits; a second
    // card would leave one that closes nothing.
    if (tool.data === 'close_loop') {
      const { id } = frozen as CloseLoopArgs;
      const waiting = desk.waitingTaintedActions?.('close_loop').find((card) => card.args.id === id);
      if (waiting) return { ok: false, error: `A card asking the owner to close loop ${id} (card ${waiting.approval_id}) is already waiting, so no second card was raised. Tell the owner that card is waiting for them; the loop stays open until they approve it.`, code: 'rejected' };
    }
    // The host's own approval line still applies on replay; a tool it never admits is refused now, not after the card.
    if (ctx.hasApproval !== undefined) {
      const check = ctx.hasApproval;
      const admitted = await (async () => check({ tool: tool.data, args: frozen, session: ctx.session ?? null }))().catch(() => false);
      if (!admitted) return { ok: false, error: `${tool.data} is not allowed on this Waldo even with approval; tell the owner what you would do.`, code: 'forbidden' };
    }
    const digest = await argumentDigest(frozen);
    if (digest === null) return { ok: false, error: 'The args could not be frozen as plain JSON.', code: 'invalid_args' };
    const proposal_id = await desk.proposeTaintedAction({
      operation_ref: await ownerEffectOperationRef(ctx), tool: tool.data, args: frozen, args_digest: digest, reasoning: args.reasoning, source: 'external',
      ...(preview ? { preview } : {}), ...(ctx.askedIn ? { asked_in: ctx.askedIn } : {}),
    }, { why: callWhy(ctx), call: ctx?.toolCallId });
    return {
      ok: true,
      data: { proposal_id, tool: tool.data, status: proposalStatus(desk.placement?.(proposal_id), 'sent to the owner with Do it / Not now buttons', 'Nothing ran.'), executed: false },
      source_taint: null,
    };
  },
});

// Runs an approved tainted action exactly as frozen: the same dispatcher, hooks and handlers as a turn, with the
// approval token naming this one call. The outcome claims only what the replay established, so the desk can tell a
// refusal before the handler ran from a handler that ran and failed, and leaves anything else uncertain.
export const taintedActionReplay = (input: Readonly<{
  handlers: () => DispatchToolOptions<ToolDispatcherContext>['handlers'];
  context: () => ToolDispatcherContext;
}>) => async (proposal: TaintedActionProposal, approvalRef: string): Promise<TaintedActionOutcome> => {
  const tool = toolNameSchema.safeParse(proposal.tool);
  if (!tool.success) return { status: 'rejected', message: 'It was refused before it ran.', code: 'unknown_tool' };
  let ran = false;
  const handlers = input.handlers().map((handler) => handler.name !== tool.data ? handler : {
    ...handler,
    handle: async (args: unknown, ctx: ToolDispatcherContext) => { ran = true; return handler.handle(args, ctx); },
  });
  const callRef = `approval:${approvalRef}`;
  const ctx: ToolDispatcherContext = {
    ...input.context(), toolArgSourceTaint: 'external', turnId: callRef, toolCallId: callRef,
    approvedTaintedAction: { tool: tool.data, args_digest: proposal.args_digest }, ...(proposal.asked_in ? { askedIn: proposal.asked_in } : {}),
  };
  const result = await dispatchTool({ id: callRef, name: tool.data, args: proposal.args }, ctx, { handlers });
  // The owner reads the outcome. The tool's payload and its error text were written for the model and can carry readings, ids
  // or internal names, so the owner gets a fixed line and the trace keeps only the typed code.
  if (result.ok) return { status: 'done', message: '' };
  if (!ran) return { status: 'rejected', message: 'It was refused before it ran.', code: result.code };
  return result.reason === 'tool_result_error'
    ? { status: 'failed', message: result.code === 'rejected' ? 'It ran and changed nothing.' : 'It ran and failed.', code: result.code }
    : { status: 'uncertain', message: 'Its result could not be confirmed.', code: result.code };
};

// The dispatcher context an approved replay runs under: the owner's identity and the host's own approval line,
// sanitiser and egress allowlist, with fresh canaries. The replay adds the taint and the approval token itself.
export const approvalReplayContext = (input: Readonly<{
  authenticatedUserId: string;
  hasApproval: NonNullable<ToolDispatcherContext['hasApproval']>;
  sanitise: NonNullable<ToolDispatcherContext['sanitise']>;
  egressAllowlist?: readonly string[];
}>): ToolDispatcherContext => {
  const canaryTokens = Array.from({ length: 3 }, () => crypto.randomUUID().replaceAll('-', '').slice(0, 16));
  return {
    authenticatedUserId: input.authenticatedUserId, trigger: 'user_message', canaryTokens, sourceTaint: null, toolArgSourceTaint: 'external',
    hasApproval: input.hasApproval, sanitise: input.sanitise, runTools: APPROVED_REPLAY_RUN,
    ...(input.egressAllowlist === undefined ? {} : { egressAllowlist: input.egressAllowlist }),
    session: buildSessionState({ trigger: 'user_message', canary_tokens: canaryTokens, started_at: Date.now() }),
  };
};

// An approved card's frozen call, run by its replay job under the job's run scope (a browser step needs a scope the owner's
// browser accepts, which a decision cannot hold). The card must still be running under the digest the job froze; anything
// else is refused before the tool runs.
export const approvalJobReplay = (input: Readonly<{
  current(approvalId: string, argsDigest: string): Promise<boolean>;
  handlers: () => DispatchToolOptions<ToolDispatcherContext>['handlers'];
  context: () => ToolDispatcherContext;
}>) => async (brief: Readonly<{ approval_id: string; tool: string; args: Record<string, unknown>; args_digest: string }>, scope: RunEffectScope): Promise<TaintedActionOutcome> => {
  if (!await input.current(brief.approval_id, brief.args_digest)) return { status: 'failed', message: 'The stored action no longer matches what you approved, so nothing ran.' };
  return taintedActionReplay({ handlers: input.handlers, context: () => ({ ...input.context(), runScope: scope }) })(
    { tool: brief.tool, args: brief.args, args_digest: brief.args_digest, reasoning: '', source: 'external' }, brief.approval_id);
};
