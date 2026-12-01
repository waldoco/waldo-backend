import type { RunEffectScope } from '../channels/run-effect-scope';
import { peelWhy, type TrailRead, type TrailStep } from './why-trail';
import type { RunOrigin } from '@waldo/contracts';
import {
  TOOL_PERMISSIONS,
  ALWAYS_ON_TOOLS,
  EXTERNAL_ORIGIN_TOOLS,
  VARYING_ORIGIN_TOOLS,
  LAZY_DISCOVERY_TRIGGERS,
  errorCodeSchema,
  rungBlockedOutcomeSchema,
  handlerAllowlistMatchesAcl,
  sessionToolAllowed,
  connectIntentSchema,
  sourceTaintSchema,
  trustedToolEffectReceiptUnavailableSchema,
  toolError,
  toolResultFixSchema,
  TOOL_SPILL_VIEW_MAX_CHARS,
  toolNameSchema,
  triggerTypeSchema,
  waldoCardSchema,
  type ConnectIntent,
  type ErrorCode,
  type ToolError,
  type RungBlockedOutcome,
  type ToolErrorCode,
  type HookPayload,
  type HookEvent,
  type SessionState,
  type SanitiseCheck,
  type SanitiseDenialDiagnostic,
  type SanitiseFailureReason,
  type SourceTaint,
  type ToolHandler,
  type ToolName,
  type TrustedToolEffect,
  type TriggerType,
  type WaldoCard,
} from '@waldo/contracts';
import {
  HookHaltError,
  HOOK_REGISTRY,
  invalidArgumentsCause,
  runHooks,
  type ArgumentIssue,
  type HookRegistry,
  type HookRuntimeContext,
} from '../hooks/registry';
import { DEEP_ENCODING_MARKER, guardForOffload, sanitiseDenialLabel } from '../scribe/sanitiser';
import { sha256Hex, stableJson } from '../context-composer/canonical';
import type { StoredPut, ToolOutputStore } from '../conversation/tool-output-store';
import type { OpenFile } from '../channels/opened-files';
import { TOOL_RECORDS } from './records';
import { runToolRefusal, STRICTEST_RUN, type RunToolFacts } from './run-authority';
import { READ_TOOL_TIMEOUT_MS } from '../llm/time-budget';

export type RuntimeToolCall = {
  id: string;
  name: ToolName;
  args: unknown;
};

type FailedToolCallParse<Repaired extends boolean = boolean> = {
  ok: false;
  repaired: Repaired;
  error: string;
  code: ErrorCode;
};

export type ParseToolCallsResult =
  | { ok: true; repaired: boolean; calls: RuntimeToolCall[] }
  | FailedToolCallParse;

export type ToolDispatcherContext = HookRuntimeContext & {
  authenticatedUserId: string;
  assertTaskSourceCurrent?: () => Promise<void>;
  // What started this run, set once at its start; a standing grant acts only for the origins its class allows.
  runOrigin?: RunOrigin;
  // Set by the host only on a turn the owner's own message started, with no one else's words in it: that message's ref and
  // when the turn took it. A tool that acts on the owner's word reads it here, never from its arguments. ownWordsOnly: every
  // part of the message is the owner's own typed or spoken words, with no transcript of a file they sent and no media note.
  // words: those own words alone, for the recipient guard (approvals ownerStartedTurn); never a quote, transcript or note.
  ownerMessage?: Readonly<{ messageRef: string; receivedAt: number; ownWordsOnly?: boolean; words?: string }>;
  // Set by the host when this turn's context carries text that may be someone else's from before the turn: a row on the
  // conversation the model reads (a reply that read outside content, a Brief, a forward, a marked summary) or a recalled note
  // or past message that is not the owner's own. Work the owner asks for then still goes to a card (ownerAsked).
  carriedOutside?: boolean;
  // The run's malicious-stranger flag (flag_stranger_content), shared with its children; up, its sends and egress wait on the owner.
  flaggedMalicious?: () => boolean;
  flagMalicious?: (flag: Readonly<{ signal: string }>) => void;
  // Where this turn's outside content came from, one entry per tainting result: the result's own taint_origin (for example
  // mcp:<server>), else '*'. The tool loop keeps it next to toolArgSourceTaint and never instead of it; absent means unknown.
  taintOrigins?: readonly string[];
  turnId?: string;
  toolCallId?: string;
  runScope?: RunEffectScope;
  // Attaches a workspace file the model opened to the turn's next model step. Absent where no turn's model can take one.
  openFile?: OpenFile;
  session: SessionState;
  // A host hold on one tool for now (the owner's spend ceiling): the call is refused before anything runs.
  heldTool?: (tool: ToolName) => ToolError | null;
  // What this run is, for tools only some runs may use (run-authority runToolRefusal). Every entry point states it; a context
  // without it is checked as the strictest run (STRICTEST_RUN), never as no check.
  runTools?: RunToolFacts;
  // Set by the dispatcher for a call that has the turn's output store: keeps a long text whole behind the offload guard, so
  // the handler can show a part of it and read_tool_output pages the rest from the guarded text it returns. Null when the
  // guard refuses the text.
  keepOutput?: (text: string) => Readonly<{ stored: StoredPut; text: string }> | null;
  // "Why this changed": the turn's successful reads, which the tool loop records while the trail is on, and the steps a
  // proposing call claimed (its `why`, taken off its arguments).
  turnReads?: TrailRead[];
  // Set by a local tool loop, through the dispatch options: a call that is the turn's whole answer (a reaction standing in for the reply) closes the turn
  // with this as its reply once its round's calls have run, without another model call.
  closeTurn?: (reply: string) => void;
  claimedWhy?: unknown;
  whySteps?: readonly TrailStep[];
  // Where the owner asked: the surface and conversation of the owner's own turn, or of the turn whose card an approved replay
  // runs. Work it starts answers there.
  askedIn?: AskedIn;
};
export type AskedIn = Readonly<{ surface: string; conversation_ref: string }>;

export type DispatchToolResult = (
  | {
      ok: true;
      call_id: string;
      tool: ToolName;
      data: unknown;
      source_taint: SourceTaint;
      card?: WaldoCard;
    }
  | {
      ok: false;
      call_id: string;
      tool: ToolName | null;
      // The one error shape (contracts ToolError): error is the cause sentence, error_code the
      // stable machine code, fix what the model can do, retryable whether the same call may run
      // again. code and reason stay as the coarse ErrorCode and dispatch stage for telemetry.
      error: string;
      error_code: ToolErrorCode;
      fix: string;
      retryable: boolean;
      // Why a page or site stopped the call, when the tool knew it for certain; fix names the next rung.
      blocked?: RungBlockedOutcome;
      code: ErrorCode;
      reason: ToolDispatchErrorReason;
      source_taint?: 'external';
      // S4 (CONNECT_FLOW_DESIGN 4.4): typed auth intent for the responder's offerConnect seam.
      connect?: ConnectIntent;
      // Typed sanitise/offload-guard diagnostic: strict enums only (stage + reason), built
      // solely from the guard's own check/reason vocabulary - never payload content. Trace
      // sinks carry it with text capture off, where free-form error is stripped.
      guard?: GuardDiagnostic;
    }) & {
  // Present only after a trusted handler resolved an adapter result. This remains ephemeral until
  // RunLoopDO atomically writes its bounded checkpoint/receipt; a thrown adapter call leaves the
  // durable intent pending for reconciliation instead.
  trusted_effect?: TrustedToolEffect;
};

export type GuardDiagnostic = Readonly<{ check: SanitiseCheck; reason: SanitiseFailureReason; diagnostic?: SanitiseDenialDiagnostic }>;

// 'size_cap:invalid_payload:decode:nesting:base64:3': the check, the reason, then the denial stage when the guard named one.
export const guardLabel = ({ check, reason, diagnostic }: GuardDiagnostic): string =>
  [check, reason, ...(diagnostic ? [sanitiseDenialLabel(diagnostic)] : [])].join(':');

export type ToolDispatchErrorReason =
  | 'unknown_tool'
  | 'handler_unavailable'
  | 'effect_receipt_unavailable'
  | 'handler_acl_drift'
  | 'acl_denied'
  | 'run_refused'
  | 'held'
  | 'invalid_args'
  | 'approval_denied'
  | 'egress_denied'
  | 'sanitise_denied'
  | 'hook_halt'
  | 'handler_failed'
  | 'invalid_handler_result'
  | 'tool_result_error'
  | 'invalid_tool_result'
  | 'result_oversize'
  | 'timed_out';

export type ToolDefinition = {
  name: ToolName;
  description: string;
  autonomy_gated: boolean;
};

type PostToolUsePayload = Extract<HookPayload, { event: 'PostToolUse' }>;
type RuntimeToolHandler<Ctx> = ToolHandler<any, any, Ctx>;

export type ParseToolCallsOptions = {
  repair?: (input: { raw: unknown; error: string }) => unknown | Promise<unknown>;
};

export type DispatchToolOptions<Ctx extends ToolDispatcherContext> = {
  handlers: readonly RuntimeToolHandler<Ctx>[];
  extraHooks?: HookRegistry<Ctx>;
  maxResultJsonChars?: number;
  offload?: ToolOutputStore;
  // Handed to the handler as ctx.closeTurn, leaving the caller's ctx (and what hooks write back to it) as it is.
  closeTurn?: (reply: string) => void;
  trustedEffect?: Readonly<{
    prepare(input: Readonly<{ tool: ToolName; args: unknown }>): Promise<TrustedToolEffect>;
  }>;
  // When the turn's tool time ends (epoch ms). A read still running then is given up; absent, only the read limit applies.
  toolDeadline?: number;
  // A handler that throws shows the model what it threw (guarded and cut), not only the generic cause, so the
  // model can choose another way instead of telling the owner the tool failed.
  showHandlerErrors?: boolean;
};

const HANDLER_ERROR_CHARS = 500;
// The thrown message passes the same guard as any stored output (canaries, credentials, deep encodings); a message the guard
// refuses shows nothing of itself.
const thrownCause = (error: unknown, ctx: ToolDispatcherContext): string | undefined => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (message.trim() === '') return undefined;
  const guarded = guardForOffload({ payload: message.slice(0, HANDLER_ERROR_CHARS * 2), destination: 'internal_context', canary_tokens: ctx.session?.canary_tokens ?? [], source_taint: 'external' });
  if (!guarded.ok || typeof guarded.payload !== 'string') return undefined;
  return `The tool threw while running: ${guarded.payload.slice(0, HANDLER_ERROR_CHARS)}`;
};

const DEFAULT_MAX_RESULT_JSON_CHARS = 16_384;
// Room for a provider's diagnostic or a subagent's partial report. A longer error is stored whole when the turn can
// store outputs, else cut, so the model always sees a bounded head.
export const MAX_TOOL_ERROR_CHARS = 2_000;

// The identity of a tool call's arguments: sha256 over canonical JSON, so a proposal and its replay agree on the
// bytes whatever key order the model used. null when the arguments cannot be canonicalised (never a plain JSON object).
export const argumentDigest = async (args: unknown): Promise<string | null> => {
  try { return await sha256Hex(stableJson(args)); } catch { return null; }
};

export async function parseToolCalls(
  raw: unknown,
  options: ParseToolCallsOptions = {},
): Promise<ParseToolCallsResult> {
  const parsed = parseToolCallsOnce(raw);
  if (parsed.ok || options.repair === undefined) {
    return parsed;
  }

  let repairedRaw: unknown;
  try {
    repairedRaw = await options.repair({ raw, error: parsed.error });
  } catch {
    return failParse('tool-call repair failed', true);
  }

  const repaired = parseToolCallsOnce(repairedRaw);
  return repaired.ok ? { ...repaired, repaired: true } : { ...repaired, repaired: true };
}

export async function dispatchTool<Ctx extends ToolDispatcherContext>(
  call: RuntimeToolCall,
  ctx: Ctx,
  options: DispatchToolOptions<Ctx>,
): Promise<DispatchToolResult> {
  const tool = toolNameSchema.safeParse(call.name);
  if (!tool.success) {
    return failDispatch(call.id, null, toolError('unknown_tool'), 'invalid_args', 'unknown_tool');
  }

  if (
    typeof ctx.authenticatedUserId !== 'string' ||
    ctx.authenticatedUserId.trim().length === 0
  ) {
    return failDispatch(
      call.id,
      tool.data,
      toolError('unauthenticated'),
      'auth_failed',
      'hook_halt',
    );
  }

  if (!sessionToolAllowed(ctx.session, tool.data)) {
    return failDispatch(
      call.id,
      tool.data,
      toolError('acl_denied'),
      'forbidden',
      'acl_denied',
    );
  }

  const refused = runToolRefusal(tool.data, ctx.runTools ?? STRICTEST_RUN);
  if (refused) return failDispatch(call.id, tool.data, refused, 'forbidden', 'run_refused');

  const handler = options.handlers.find((candidate) => candidate.name === tool.data);
  if (handler === undefined) {
    return failDispatch(
      call.id,
      tool.data,
      toolError('handler_unavailable'),
      'not_found',
      'handler_unavailable',
    );
  }

  if (!handlerAllowlistMatchesAcl(handler.name, handler.trigger_allowlist)) {
    return failDispatch(
      call.id,
      tool.data,
      toolError('handler_acl_drift'),
      'transient',
      'handler_acl_drift',
    );
  }

  const held = ctx.heldTool?.(tool.data);
  if (held) return failDispatch(call.id, tool.data, held, 'rejected', 'held');

  // An approval token names one frozen call. A call that is not that call fails closed here, before any hook
  // could read the token and admit it.
  if (ctx.approvedTaintedAction !== undefined && (ctx.approvedTaintedAction.tool !== tool.data || await argumentDigest(call.args) !== ctx.approvedTaintedAction.args_digest)) {
    return failDispatch(call.id, tool.data, toolError('approval_denied', 'The approval covers a different tool call.'), 'forbidden', 'approval_denied');
  }

  // The card-only marker is the handler's own declaration, carried to the hooks for this call alone; a context that
  // arrives already carrying one was not built here and fails closed.
  if (ctx.proposalOnlyCall !== undefined) {
    return failDispatch(call.id, tool.data, toolError('approval_denied'), 'forbidden', 'approval_denied');
  }
  const hookCtx: Ctx = handler.proposal_only === true ? { ...ctx, proposalOnlyCall: tool.data } : ctx;
  const { args: callArgs, why: claimedWhy } = handler.takes_why === true ? peelWhy(call.args) : { args: call.args, why: undefined };

  let preToolPayload: Extract<HookPayload, { event: 'PreToolUse' }> = {
    event: 'PreToolUse',
    tool: tool.data,
    args: callArgs,
  };
  try {
    const nextPayload = await runTerminalHooks(
      'PreToolUse',
      preToolPayload,
      hookCtx,
      options.extraHooks,
    );
    if (nextPayload.event !== 'PreToolUse' || nextPayload.tool !== tool.data) {
      return failDispatch(
        call.id,
        tool.data,
        toolError('invalid_args'),
        'transient',
        'invalid_args',
      );
    }
    preToolPayload = nextPayload;
  } catch (error) {
    return hookFailure(call.id, tool.data, error);
  }

  let handlerResult: unknown;
  let settledTrustedEffect: TrustedToolEffect | undefined;
  const startedAt = Date.now();
  let args: unknown;
  try {
    args = handler.schema.parse(preToolPayload.args);
  } catch (error) {
    // A handler's schema can be stricter than the registry's, which the PreToolUse hook already checked.
    const issues = (error as { issues?: unknown } | null)?.issues;
    return failDispatch(
      call.id,
      tool.data,
      toolError('invalid_args', Array.isArray(issues) ? invalidArgumentsCause(issues as readonly ArgumentIssue[]) : undefined),
      'invalid_args',
      'invalid_args',
    );
  }

  let trustedEffect: TrustedToolEffect | undefined;
  if (options.trustedEffect !== undefined) {
    const executeOrReconcile = handler.executeOrReconcile;
    if (
      handler.idempotentOnKey !== true ||
      executeOrReconcile === undefined ||
      handler.reconcileTrustedEffect === undefined
    ) {
      return failDispatch(
        call.id,
        tool.data,
        toolError('effect_receipt_unavailable'),
        'transient',
        'effect_receipt_unavailable',
      );
    }
    // Preparation happens after every pre-tool hook and argument schema validation but before
    // handler I/O. The digest therefore names the exact arguments that cross the adapter
    // boundary, while the durable intent is still committed first by RunLoopDO. Do not catch
    // this callback: a storage/programming fault must retain its original cause.
    ctx.runScope?.admit();
    trustedEffect = await options.trustedEffect.prepare({ tool: tool.data, args });
  }

  try {
    if (trustedEffect !== undefined) {
      const executeOrReconcile = handler.executeOrReconcile;
      if (executeOrReconcile === undefined) throw new Error('trusted tool reconciler disappeared');
      ctx.runScope?.admit();
      handlerResult = await executeOrReconcile(args, ctx, trustedEffect);
    } else {
      ctx.runScope?.admit();
      const store = options.offload;
      const limit = readLimitMs(tool.data, options.toolDeadline);
      const settled = await withinLimit(() => handler.handle(args, { ...ctx, toolCallId: call.id, ...(claimedWhy === undefined ? {} : { claimedWhy }), ...(store ? { keepOutput: (text: string) => keepGuarded(call.id, tool.data, text, ctx, store) } : {}), ...(options.closeTurn ? { closeTurn: options.closeTurn } : {}) }), limit);
      if (settled === GIVEN_UP) return failDispatch(call.id, tool.data, readTimedOut(limit!), 'transient', 'timed_out');
      handlerResult = settled;
    }
  } catch (error) {
    // A trusted adapter can have crossed its side-effect boundary before an unexpected throw.
    // Preserve that original cause and leave the durable intent for reconciliation; collapsing it
    // into a normal tool failure would falsely make the effect look settled.
    if (trustedEffect !== undefined) throw error;
    return failDispatch(call.id, tool.data, toolError('handler_failed', options.showHandlerErrors === true ? thrownCause(error, ctx) : undefined), 'transient', 'handler_failed');
  }

  ctx.runScope?.admit();
  if (
    trustedEffect !== undefined &&
    trustedToolEffectReceiptUnavailableSchema.safeParse(handlerResult).success
  ) {
    return failDispatch(
      call.id,
      tool.data,
      toolError('effect_receipt_unavailable'),
      'transient',
      'effect_receipt_unavailable',
    );
  }
  if (trustedEffect !== undefined) settledTrustedEffect = trustedEffect;

  const parsedHandlerResult = parseToolResult(handlerResult, tool.data);
  if (parsedHandlerResult === null) {
    return withTrustedEffect(failDispatch(
      call.id,
      tool.data,
      toolError('invalid_handler_result'),
      'transient',
      'invalid_handler_result',
    ), settledTrustedEffect);
  }

  // Bound before sanitise: the PostToolUse sanitiser denies oversized payloads outright, which
  // killed large legitimate reads before the offload store could shrink them. Offload the full
  // untrusted data first; the reduced head still flows through every PostToolUse hook.
  let effectiveHandlerResult = parsedHandlerResult;
  if (parsedHandlerResult.ok && options.offload !== undefined) {
    const full = JSON.stringify(parsedHandlerResult.data);
    if (full.length > (options.maxResultJsonChars ?? DEFAULT_MAX_RESULT_JSON_CHARS)) {
      ctx.runScope?.admit();
      const offloaded = offloadResult(call.id, tool.data, full, ctx, options.offload, spillView(handler, parsedHandlerResult.data));
      if (!offloaded.ok) return withTrustedEffect(offloaded.result, settledTrustedEffect);
      effectiveHandlerResult = { ...parsedHandlerResult, data: offloaded.data };
    }
  }

  let postToolPayload: PostToolUsePayload = {
    event: 'PostToolUse' as const,
    tool: tool.data,
    result: effectiveHandlerResult,
    latency_ms: Math.max(0, Date.now() - startedAt),
  };
  try {
    ctx.runScope?.admit();
    const nextPayload = await runTerminalHooks(
      'PostToolUse',
      postToolPayload,
      ctx,
      options.extraHooks,
    );
    if (nextPayload.event !== 'PostToolUse' || nextPayload.tool !== tool.data) {
      return withTrustedEffect(failDispatch(
        call.id,
        tool.data,
        toolError('invalid_tool_result'),
        'transient',
        'invalid_tool_result',
      ), settledTrustedEffect);
    }
    postToolPayload = nextPayload;
  } catch (error) {
    // HookHaltError is the declared governed post-effect rejection vocabulary. Any other
    // exception may be a storage/programming fault after the adapter I/O boundary: leave the
    // intent unreceipted so RunLoopDO can reconcile it rather than invent a terminal receipt.
    if (settledTrustedEffect !== undefined && !(error instanceof HookHaltError)) throw error;
    return withTrustedEffect(hookFailure(call.id, tool.data, error), settledTrustedEffect);
  }

  ctx.runScope?.admit();
  const finalResult = parseToolResult(postToolPayload.result, tool.data);
  if (finalResult === null) {
    return withTrustedEffect(failDispatch(
      call.id,
      tool.data,
      toolError('invalid_tool_result'),
      'transient',
      'invalid_tool_result',
    ), settledTrustedEffect);
  }

  if (!finalResult.ok) {
    const error = boundedError(call.id, finalResult.error, ctx, options.offload);
    if (error === null) {
      return withTrustedEffect(failDispatch(
        call.id,
        tool.data,
        toolError(finalResult.code, 'The tool failed and its error text was too large to show.', finalResult.blocked, finalResult.fix),
        finalResult.code,
        'tool_result_error',
      ), settledTrustedEffect);
    }

    return withTrustedEffect(failDispatch(
      call.id,
      tool.data,
      toolError(finalResult.code, error, finalResult.blocked, finalResult.fix),
      finalResult.code,
      'tool_result_error',
      finalResult.source_taint,
      finalResult.connect,
    ), settledTrustedEffect);
  }

  const resultSize = jsonCharLength(finalResult, settledTrustedEffect !== undefined);
  if (resultSize === null) {
    return withTrustedEffect(failDispatch(
      call.id,
      tool.data,
      toolError('invalid_tool_result'),
      'transient',
      'invalid_tool_result',
    ), settledTrustedEffect);
  }

  if (resultSize > (options.maxResultJsonChars ?? DEFAULT_MAX_RESULT_JSON_CHARS)) {
    if (options.offload !== undefined) {
      const full = JSON.stringify(finalResult.data);
      ctx.runScope?.admit();
      const offloaded = offloadResult(call.id, tool.data, full, ctx, options.offload, spillView(handler, finalResult.data));
      if (!offloaded.ok) return withTrustedEffect(offloaded.result, settledTrustedEffect);
      return withTrustedEffect({
        ok: true,
        call_id: call.id,
        tool: tool.data,
        data: offloaded.data,
        source_taint: finalResult.source_taint,
      }, settledTrustedEffect);
    }
    return withTrustedEffect(failDispatch(
      call.id,
      tool.data,
      toolError('result_oversize'),
      'oversize',
      'result_oversize',
    ), settledTrustedEffect);
  }

  return withTrustedEffect(
    finalResult.card === undefined
      ? {
          ok: true,
          call_id: call.id,
          tool: tool.data,
          data: finalResult.data,
          source_taint: finalResult.source_taint,
        }
      : {
          ok: true,
          call_id: call.id,
          tool: tool.data,
          data: finalResult.data,
          source_taint: finalResult.source_taint,
          card: finalResult.card,
        },
    settledTrustedEffect,
  );
}

// Recover one already-issued trusted tool effect without replaying its plan arguments, running
// pre-tool hooks, or touching a ContextComposer/replay artifact. The adapter contract is
// intentionally key-only here: it must return its own prior receipt or an explicit unavailable
// result, never issue a fresh side effect.
export async function reconcileTrustedToolEffect<Ctx extends ToolDispatcherContext>(
  input: Readonly<{
    callRef: string;
    tool: ToolName;
    ctx: Ctx;
    effect: TrustedToolEffect;
    handlers: readonly RuntimeToolHandler<Ctx>[];
    extraHooks?: HookRegistry<Ctx>;
    maxResultJsonChars?: number;
  offload?: ToolOutputStore;
  }>,
): Promise<DispatchToolResult> {
  const tool = toolNameSchema.safeParse(input.tool);
  if (!tool.success) {
    return failDispatch(input.callRef, null, toolError('unknown_tool'), 'invalid_args', 'unknown_tool');
  }
  if (
    typeof input.ctx.authenticatedUserId !== 'string' ||
    input.ctx.authenticatedUserId.trim().length === 0
  ) {
    return failDispatch(input.callRef, tool.data, toolError('unauthenticated'), 'auth_failed', 'hook_halt');
  }
  if (!sessionToolAllowed(input.ctx.session, tool.data)) {
    return failDispatch(input.callRef, tool.data, toolError('acl_denied'), 'forbidden', 'acl_denied');
  }
  const handler = input.handlers.find((candidate) => candidate.name === tool.data);
  if (handler === undefined) {
    return failDispatch(
      input.callRef,
      tool.data,
      toolError('handler_unavailable'),
      'not_found',
      'handler_unavailable',
    );
  }
  if (!handlerAllowlistMatchesAcl(handler.name, handler.trigger_allowlist)) {
    return failDispatch(
      input.callRef,
      tool.data,
      toolError('handler_acl_drift'),
      'transient',
      'handler_acl_drift',
    );
  }
  if (
    input.effect.operation !== 'reconcile' ||
    handler.idempotentOnKey !== true ||
    handler.reconcileTrustedEffect === undefined
  ) {
    return failDispatch(
      input.callRef,
      tool.data,
      toolError('effect_receipt_unavailable'),
      'transient',
      'effect_receipt_unavailable',
    );
  }

  // Do not catch: an unexpected adapter/storage/programming throw may occur after the original
  // external effect. RunLoopDO must retain its intent and preserve the cause for a later keyed
  // recovery rather than inventing a receipt.
  const handlerResult = await handler.reconcileTrustedEffect(input.effect);
  if (trustedToolEffectReceiptUnavailableSchema.safeParse(handlerResult).success) {
    return failDispatch(
      input.callRef,
      tool.data,
      toolError('effect_receipt_unavailable'),
      'transient',
      'effect_receipt_unavailable',
    );
  }
  const parsed = parseToolResult(handlerResult, tool.data);
  if (parsed === null) {
    return withTrustedEffect(failDispatch(
      input.callRef,
      tool.data,
      toolError('invalid_handler_result'),
      'transient',
      'invalid_handler_result',
    ), input.effect);
  }
  let postToolPayload: PostToolUsePayload = {
    event: 'PostToolUse',
    tool: tool.data,
    result: parsed,
    // The adapter-owned receipt is already complete; no fresh I/O latency is reconstructed.
    latency_ms: 0,
  };
  try {
    input.ctx.runScope?.admit();
    const nextPayload = await runTerminalHooks(
      'PostToolUse',
      postToolPayload,
      input.ctx,
      input.extraHooks,
    );
    if (nextPayload.event !== 'PostToolUse' || nextPayload.tool !== tool.data) {
      return withTrustedEffect(failDispatch(
        input.callRef,
        tool.data,
        toolError('invalid_tool_result'),
        'transient',
        'invalid_tool_result',
      ), input.effect);
    }
    postToolPayload = nextPayload;
  } catch (error) {
    if (!(error instanceof HookHaltError)) throw error;
    return withTrustedEffect(hookFailure(input.callRef, tool.data, error), input.effect);
  }
  input.ctx.runScope?.admit();
  const finalResult = parseToolResult(postToolPayload.result, tool.data);
  if (finalResult === null) {
    return withTrustedEffect(failDispatch(
      input.callRef,
      tool.data,
      toolError('invalid_tool_result'),
      'transient',
      'invalid_tool_result',
    ), input.effect);
  }
  if (!finalResult.ok) {
    const error = boundedError(input.callRef, finalResult.error, input.ctx, input.offload);
    if (error === null) {
      return withTrustedEffect(failDispatch(
        input.callRef,
        tool.data,
        toolError(finalResult.code, 'The tool failed and its error text was too large to show.', finalResult.blocked, finalResult.fix),
        finalResult.code,
        'tool_result_error',
      ), input.effect);
    }
    return withTrustedEffect(failDispatch(
      input.callRef,
      tool.data,
      toolError(finalResult.code, error, finalResult.blocked, finalResult.fix),
      finalResult.code,
      'tool_result_error',
      finalResult.source_taint,
    ), input.effect);
  }
  const size = jsonCharLength(finalResult, true);
  if (size === null) {
    return withTrustedEffect(failDispatch(
      input.callRef,
      tool.data,
      toolError('invalid_tool_result'),
      'transient',
      'invalid_tool_result',
    ), input.effect);
  }
  if (size > (input.maxResultJsonChars ?? DEFAULT_MAX_RESULT_JSON_CHARS)) {
    return withTrustedEffect(failDispatch(
      input.callRef,
      tool.data,
      toolError('result_oversize'),
      'oversize',
      'result_oversize',
    ), input.effect);
  }
  return withTrustedEffect(
    finalResult.card === undefined
      ? {
          ok: true,
          call_id: input.callRef,
          tool: tool.data,
          data: finalResult.data,
          source_taint: finalResult.source_taint,
        }
      : {
          ok: true,
          call_id: input.callRef,
          tool: tool.data,
          data: finalResult.data,
          source_taint: finalResult.source_taint,
          card: finalResult.card,
        },
    input.effect,
  );
}

export function getAllowedTools(trigger: TriggerType): readonly ToolName[] {
  const parsed = triggerTypeSchema.parse(trigger);
  return TOOL_PERMISSIONS[parsed];
}

export function formatToolDefinitions<Ctx extends ToolDispatcherContext>(
  trigger: TriggerType,
  handlers: readonly RuntimeToolHandler<Ctx>[],
): ToolDefinition[] {
  const allowed = new Set(getAllowedTools(trigger));
  const loadable = LAZY_DISCOVERY_TRIGGERS.includes(trigger)
    ? new Set(ALWAYS_ON_TOOLS.filter((tool) => allowed.has(tool)))
    : allowed;
  return handlers
    .filter((handler) => loadable.has(handler.name))
    .map((handler) => ({
      name: handler.name,
      description: handler.description,
      autonomy_gated: handler.autonomy_gated,
    }));
}

function parseToolCallsOnce(raw: unknown): ParseToolCallsResult {
  const source = parseToolCallSource(raw);
  if (!source.ok) {
    return source;
  }

  const calls: RuntimeToolCall[] = [];
  const callIds = new Set<string>();
  for (const candidate of source.candidates) {
    const parsed = parseToolCallCandidate(candidate);
    if (!parsed.ok) {
      return parsed;
    }
    if (callIds.has(parsed.call.id)) {
      return failParse('duplicate tool call id', false);
    }
    callIds.add(parsed.call.id);
    calls.push(parsed.call);
  }

  return { ok: true, repaired: false, calls };
}

type CandidateResult =
  | { ok: true; candidates: readonly unknown[] }
  | { ok: false; repaired: false; error: string; code: ErrorCode };

function parseToolCallSource(raw: unknown): CandidateResult {
  if (typeof raw === 'string') {
    try {
      return parseToolCallSource(JSON.parse(raw) as unknown);
    } catch {
      return failParse('tool-call text is not valid JSON', false);
    }
  }

  if (Array.isArray(raw)) {
    return { ok: true, candidates: raw };
  }

  if (!isRecord(raw)) {
    return failParse('tool-call response must be an object, array, or JSON text', false);
  }

  if (Array.isArray(raw.content)) {
    return { ok: true, candidates: raw.content.filter(isPossibleToolUseBlock) };
  }

  if (Array.isArray(raw.tool_calls)) {
    return { ok: true, candidates: raw.tool_calls };
  }

  const choiceCalls = toolCallsFromChoices(raw.choices);
  if (choiceCalls !== null) {
    return { ok: true, candidates: choiceCalls };
  }

  if (typeof raw.text === 'string') {
    return parseToolCallSource(raw.text);
  }

  return { ok: true, candidates: [] };
}

type ParsedCandidate =
  | { ok: true; call: RuntimeToolCall }
  | { ok: false; repaired: false; error: string; code: ErrorCode };

function parseToolCallCandidate(candidate: unknown): ParsedCandidate {
  if (!isRecord(candidate)) {
    return failParse('tool call must be an object', false);
  }

  const id = candidate.id;
  if (typeof id !== 'string' || id.length === 0) {
    return failParse('tool call id missing', false);
  }

  const name = candidateName(candidate);
  const parsedName = toolNameSchema.safeParse(name);
  if (!parsedName.success) {
    return failParse('unknown tool', false);
  }

  const args = candidateArgs(candidate);
  if (!isRecord(args)) {
    return failParse('tool call args missing or malformed', false);
  }

  return { ok: true, call: { id, name: parsedName.data, args } };
}

function candidateName(candidate: Readonly<Record<string, unknown>>): unknown {
  if (typeof candidate.name === 'string') {
    return candidate.name;
  }
  if (isRecord(candidate.function)) {
    return candidate.function.name;
  }
  if (typeof candidate.tool === 'string') {
    return candidate.tool;
  }
  return undefined;
}

function candidateArgs(candidate: Readonly<Record<string, unknown>>): unknown {
  if (Object.prototype.hasOwnProperty.call(candidate, 'input')) {
    return candidate.input;
  }
  if (Object.prototype.hasOwnProperty.call(candidate, 'args')) {
    return candidate.args;
  }
  if (Object.prototype.hasOwnProperty.call(candidate, 'arguments')) {
    return parseArguments(candidate.arguments);
  }
  if (
    isRecord(candidate.function) &&
    Object.prototype.hasOwnProperty.call(candidate.function, 'arguments')
  ) {
    return parseArguments(candidate.function.arguments);
  }
  return undefined;
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }

  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isPossibleToolUseBlock(value: unknown): boolean {
  return isRecord(value) && (value.type === 'tool_use' || value.type === 'tool_call');
}

function toolCallsFromChoices(choices: unknown): readonly unknown[] | null {
  if (!Array.isArray(choices)) {
    return null;
  }

  return choices.flatMap((choice) => {
    if (
      !isRecord(choice) ||
      !isRecord(choice.message) ||
      !Array.isArray(choice.message.tool_calls)
    ) {
      return [];
    }
    return choice.message.tool_calls;
  });
}

async function runTerminalHooks<Ctx extends ToolDispatcherContext>(
  event: HookEvent,
  payload: HookPayload,
  ctx: Ctx,
  extraHooks: HookRegistry<Ctx> | undefined,
): Promise<HookPayload> {
  const transformed =
    extraHooks === undefined
      ? payload
      : await runHooks(event, payload, ctx, { registry: extraHooks, commitContext: false });
  return runHooks(event, transformed, ctx, {
    registry: HOOK_REGISTRY as HookRegistry<Ctx>,
  });
}

function hookFailure(callId: string, tool: ToolName, error: unknown): DispatchToolResult {
  if (error instanceof HookHaltError) {
    return failDispatch(callId, tool, error.toolError, error.code, reasonFromHook(error.hook));
  }
  return failDispatch(callId, tool, toolError('hook_failed'), 'transient', 'hook_halt');
}

function failParse(error: string, repaired: false): FailedToolCallParse<false>;
function failParse(error: string, repaired: true): FailedToolCallParse<true>;
function failParse(error: string, repaired: boolean): ParseToolCallsResult & { ok: false } {
  return { ok: false, repaired, error, code: 'invalid_args' };
}


type OffloadedResult =
  | { ok: true; data: { stored_output: string; total_chars: number; stored_chars: number; truncated: boolean; head?: string; inline?: unknown; read_with: 'read_tool_output'; withheld?: { count: number; note: string } } }
  | { ok: false; result: DispatchToolResult };

// Raw external output is never stored: the offload guard runs the full sanitise pipeline minus
// the destination size cap (storage is not model context). Only guarded text reaches the store,
// so a read-back slice can never expose unguarded content, including a secret that would span
// read chunks.
// The handler's spill view of a result it is about to store, or undefined when it has none or the view cannot be built
// from this data (a hook may have reshaped it): then the stored text's first characters are shown, as for any tool.
const spillView = (handler: Pick<ToolHandler<unknown, unknown, ToolDispatcherContext>, 'spill'> | undefined, data: unknown): unknown => {
  if (handler?.spill === undefined) return undefined;
  try { return handler.spill(data); } catch { return undefined; }
};
// The view passes the same guard as the stored text, and is shown only when it survives whole and still parses.
const guardedView = (view: unknown, ctx: ToolDispatcherContext): unknown => {
  const text = JSON.stringify(view);
  if (typeof text !== 'string' || text.length > TOOL_SPILL_VIEW_MAX_CHARS) return undefined;
  const guarded = guardForOffload({ payload: text, destination: 'internal_context', canary_tokens: ctx.session?.canary_tokens ?? [], source_taint: 'external' });
  if (!guarded.ok || typeof guarded.payload !== 'string') return undefined;
  try { return JSON.parse(guarded.payload); } catch { return undefined; }
};

// The stored text's first characters, never ending in half of a character that takes two code units.
const headOf = (text: string) => {
  const last = text.charCodeAt(3_999);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? 3_999 : 4_000);
};

const offloadResult = (
  callId: string,
  tool: ToolName,
  full: string,
  ctx: ToolDispatcherContext,
  store: ToolOutputStore,
  view?: unknown,
): OffloadedResult => {
  const guarded = guardForOffload({
    payload: full,
    destination: 'internal_context',
    canary_tokens: ctx.session?.canary_tokens ?? [],
    source_taint: 'external',
  });
  if (!guarded.ok) {
    const guard: GuardDiagnostic = { check: guarded.check, reason: guarded.reason, ...(guarded.diagnostic ? { diagnostic: guarded.diagnostic } : {}) };
    return {
      ok: false,
      result: failDispatch(
        callId,
        tool,
        // Typed enums only - the denied stage/reason stay provable from the trace without any
        // provider content (live QA could not name the exact check before this).
        toolError('sanitise_denied', `tool result failed the offload guard: ${guardLabel(guard)}`),
        guarded.reason === 'oversize' ? 'oversize' : 'forbidden',
        'sanitise_denied',
        undefined,
        undefined,
        guard,
      ),
    };
  }
  const text = typeof guarded.payload === 'string' ? guarded.payload : JSON.stringify(guarded.payload);
  const stored = store.put(text, { call_id: callId, tool });
  // A cut store still shows the view: it is built from the whole result, so it keeps every item's flags, and next says
  // what read_tool_output cannot reach.
  const inline = view === undefined ? undefined : guardedView(view, ctx);
  const withheld = guarded.redactions.find((redaction) => redaction.kind === 'deep_encoding')?.count;
  return {
    ok: true,
    // total_chars is the full guarded length; stored_chars + truncated say what is actually
    // retrievable - the receipt never claims retrievable output the store did not keep
    data: {
      stored_output: stored.id, total_chars: stored.original_chars, stored_chars: stored.stored_chars, truncated: stored.truncated, ...(inline === undefined ? { head: headOf(text) } : { inline }), read_with: 'read_tool_output',
      ...(stored.truncated ? { next: `Only the first ${stored.stored_chars} characters were kept, so read_tool_output cannot reach the rest. Make the same call asking for less (a smaller limit, a narrower range, or one item) to see what was cut.` } : {}),
      ...(withheld === undefined ? {} : { withheld: { count: withheld, note: `${withheld === 1 ? 'One value was' : `${withheld} values were`} withheld in place as ${DEEP_ENCODING_MARKER}, because the content was encoded too deeply to check. Nothing else in the result was withheld for this.` } }),
    },
  };
};

const keepGuarded = (callId: string, tool: ToolName, text: string, ctx: ToolDispatcherContext, store: ToolOutputStore): Readonly<{ stored: StoredPut; text: string }> | null => {
  const guarded = guardForOffload({ payload: text, destination: 'internal_context', canary_tokens: ctx.session?.canary_tokens ?? [], source_taint: 'external' });
  if (!guarded.ok) return null;
  const kept = typeof guarded.payload === 'string' ? guarded.payload : JSON.stringify(guarded.payload);
  return { stored: store.put(kept, { call_id: callId, tool }), text: kept };
};

// null when the stored form is refused by the offload guard: then no part of the error is shown.
const boundedError = (callId: string, error: string, ctx: ToolDispatcherContext, store?: ToolOutputStore): string | null => {
  if (error.length <= MAX_TOOL_ERROR_CHARS) return error;
  if (store === undefined) return `${error.slice(0, MAX_TOOL_ERROR_CHARS)}\n[cut: ${error.length - MAX_TOOL_ERROR_CHARS} more characters]`;
  const guarded = guardForOffload({
    payload: error,
    destination: 'internal_context',
    canary_tokens: ctx.session?.canary_tokens ?? [],
    source_taint: 'external',
  });
  if (!guarded.ok) return null;
  const text = typeof guarded.payload === 'string' ? guarded.payload : JSON.stringify(guarded.payload);
  const stored = store.put(text, { call_id: callId });
  return `${text.slice(0, MAX_TOOL_ERROR_CHARS)}\n[full error stored as ${stored.id}: ${stored.stored_chars} of ${stored.original_chars} characters kept; call read_tool_output with this id, offset and length to read more]`;
};

// How long the turn waits for this call: a read with no claimable effect gets the read limit (a long read, the turn's
// tool time), cut to the turn's tool deadline. Null for anything else, which runs to its own end.
const readLimitMs = (tool: ToolName, toolDeadline: number | undefined): number | null => {
  const record = TOOL_RECORDS[tool];
  if (record.replay.replay !== 'safe_read' || record.claim !== null) return null;
  const limit = Math.min(record.long ? Infinity : READ_TOOL_TIMEOUT_MS, toolDeadline === undefined ? Infinity : Math.max(0, toolDeadline - Date.now()));
  return Number.isFinite(limit) ? limit : null;
};

const GIVEN_UP = Symbol('given_up');
// The handler's promise cannot be cancelled: a given-up read keeps running and its late result or throw is dropped.
async function withinLimit<T>(work: () => Promise<T>, limitMs: number | null): Promise<T | typeof GIVEN_UP> {
  const running = Promise.resolve().then(work);
  if (limitMs === null) return running;
  running.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<typeof GIVEN_UP>((resolve) => { timer = setTimeout(() => resolve(GIVEN_UP), limitMs); });
  try {
    return await Promise.race([running, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

// retryable, so the tool loop never keeps it as this turn's settled answer for the same call.
const readTimedOut = (limitMs: number): ToolError => toolError(
  'transient',
  `The tool did not answer within ${Math.max(1, Math.round(limitMs / 1_000))} s, so this turn stopped waiting. It only reads, so nothing changed.`,
  undefined,
  'Call it again with a narrower request, or get the answer another way (another tool, what you already know). Tell the owner what you could not read when nothing worked.',
);

function failDispatch(
  callId: string,
  tool: ToolName | null,
  error: ToolError,
  code: ErrorCode,
  reason: ToolDispatchErrorReason,
  sourceTaint?: SourceTaint,
  connect?: ConnectIntent,
  guard?: GuardDiagnostic,
): DispatchToolResult {
  const shaped = { error: error.cause, error_code: error.code, fix: error.fix, retryable: error.retryable, ...(error.blocked === undefined ? {} : { blocked: error.blocked }) };
  const extra = {
    ...(connect === undefined ? {} : { connect }),
    ...(guard === undefined ? {} : { guard }),
  };
  return sourceTaint === 'external'
    ? { ok: false, call_id: callId, tool, ...shaped, code, reason, source_taint: 'external', ...extra }
    : { ok: false, call_id: callId, tool, ...shaped, code, reason, ...extra };
}

function withTrustedEffect(
  result: DispatchToolResult,
  effect: TrustedToolEffect | undefined,
): DispatchToolResult {
  return effect === undefined ? result : { ...result, trusted_effect: effect };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonCharLength(value: unknown, preserveUnexpectedCause = false): number | null {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized.length : 0;
  } catch (error) {
    if (preserveUnexpectedCause) throw error;
    return null;
  }
}

function reasonFromHook(hook: string): ToolDispatchErrorReason {
  switch (hook) {
    case 'acl_check':
      return 'acl_denied';
    case 'tool_arg_zod_validate':
      return 'invalid_args';
    case 'tool_arg_sanitise':
      return 'sanitise_denied';
    case 'autonomy_gate_check':
      return 'approval_denied';
    case 'egress_allowlist_check':
      return 'egress_denied';
    case 'scribe_sanitise':
      return 'sanitise_denied';
    default:
      return 'hook_halt';
  }
}

type ParsedToolResult =
  | { ok: true; data: unknown; source_taint: SourceTaint; card?: WaldoCard }
  | { ok: false; error: string; code: ErrorCode; source_taint?: 'external'; connect?: ConnectIntent; blocked?: RungBlockedOutcome; fix?: string };

function parseToolResult(value: unknown, tool: ToolName): ParsedToolResult | null {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    return null;
  }

  if (value.ok) {
    if (
      !hasOnlyKeys(value, ['ok', 'data', 'card', 'source_taint']) ||
      !Object.prototype.hasOwnProperty.call(value, 'data')
    ) {
      return null;
    }
    const sourceTaint = sourceTaintSchema.safeParse(value.source_taint);
    if (!sourceTaint.success) return null;
    const expectsExternal = EXTERNAL_ORIGIN_TOOLS.includes(tool);
    if (!VARYING_ORIGIN_TOOLS.includes(tool) && expectsExternal !== (sourceTaint.data === 'external')) return null;
    if (!Object.prototype.hasOwnProperty.call(value, 'card')) {
      return { ok: true, data: value.data, source_taint: sourceTaint.data };
    }

    const card = waldoCardSchema.safeParse(value.card);
    return card.success
      ? { ok: true, data: value.data, source_taint: sourceTaint.data, card: card.data }
      : null;
  }

  const expectsExternal = EXTERNAL_ORIGIN_TOOLS.includes(tool);
  if (
    !hasOnlyKeys(
      value,
      expectsExternal || value.source_taint === null ? ['ok', 'error', 'code', 'source_taint', 'connect', 'blocked', 'fix'] : ['ok', 'error', 'code', 'connect', 'blocked', 'fix'],
    )
  ) {
    return null;
  }
  const code = errorCodeSchema.safeParse(value.code);
  if (typeof value.error !== 'string' || value.error.length === 0 || !code.success) {
    return null;
  }
  // S4: a typed connect intent rides the failure; anything that is not a valid intent is dropped
  // rather than failing the whole result - the fixed model-facing text already stands alone.
  const connect = value.connect === undefined ? undefined : connectIntentSchema.safeParse(value.connect);
  if (connect !== undefined && !connect.success) return null;
  const blocked = value.blocked === undefined ? undefined : rungBlockedOutcomeSchema.safeParse(value.blocked);
  if (blocked !== undefined && !blocked.success) return null;
  const fix = value.fix === undefined ? undefined : toolResultFixSchema.safeParse(value.fix);
  if (fix !== undefined && !fix.success) return null;
  const typed = { ...(connect?.success ? { connect: connect.data } : {}), ...(blocked?.success ? { blocked: blocked.data } : {}), ...(fix?.success ? { fix: fix.data } : {}) };

  if (expectsExternal) {
    if (value.source_taint !== 'external') return null;
    return {
      ok: false,
      error: value.error,
      code: code.data,
      source_taint: 'external',
      ...typed,
    };
  }
  return { ok: false, error: value.error, code: code.data, ...typed };
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}
