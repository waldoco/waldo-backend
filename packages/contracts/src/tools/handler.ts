import { z } from 'zod';
import { errorCodeSchema, rungBlockedOutcomeSchema, type ErrorCode, type RungBlockedOutcome } from '../core/error';
import { triggerTypeSchema, type TriggerType } from '../core/trigger';
import { isExternalSourceTaint, sourceTaintSchema, type SourceTaint } from '../memory/sanitise';
import { waldoCardSchema, type WaldoCard } from '../ui/card';
import { connectIntentSchema, type ConnectIntent } from './connect-intent';
import { TOOL_PERMISSIONS, type ToolName } from './permissions';

// Runtime form of core/error's AdapterResult at the tool seam (ADR-0029): every dispatched
// tool resolves a coded discriminated union, never throws. core/error keeps AdapterResult a
// static type (a generic schema would be a factory, not a value); this factory is the
// validator run at the dispatch boundary. The optional card is the tool's render surface,
// owned by ui/card.
// A failing tool's own next step, in place of its code's generic one: the field, offset or account that would make the
// call work, or why no retry will. The tool's own words, never provider text.
export const toolResultFixSchema = z.string().min(1).max(500);
export const TOOL_SPILL_VIEW_MAX_CHARS = 8_000;
export const toolResultSchema = <Data extends z.ZodType>(dataSchema: Data) =>
  z.discriminatedUnion('ok', [
    z.strictObject({
      ok: z.literal(true),
      data: dataSchema,
      card: waldoCardSchema.optional(),
      source_taint: z.null(),
    }),
    z.strictObject({ ok: z.literal(false), error: z.string().min(1), code: errorCodeSchema, source_taint: sourceTaintSchema.optional(), connect: connectIntentSchema.optional(), blocked: rungBlockedOutcomeSchema.optional(), fix: toolResultFixSchema.optional() }),
  ]);

export type ToolResult<T> =
  | { ok: true; data: T; source_taint: SourceTaint; card?: WaldoCard }
  // connect (CONNECT_FLOW_DESIGN 4.4): a typed auth intent the responder turns into the channel's
  // connect affordance. Never a URL - the model only ever sees fixed words.
  // blocked: why a page or site stopped the call, when the tool knows it for certain; the refusal's fix names the next rung.
  // fix: the tool's own recovery step (toolResultFixSchema), shown in place of the code's generic one.
  | { ok: false; error: string; code: ErrorCode; source_taint?: SourceTaint; connect?: ConnectIntent; blocked?: RungBlockedOutcome; fix?: string };

// The trusted RunLoop V2 path provides this content-free capability only after it has committed
// a durable effect intent. A handler that cannot reconcile a retry on this key must not be used
// for a trusted effect; ordinary dispatcher callers remain on handle().
export type TrustedToolEffect = Readonly<{
  idempotency_key: string;
  request_digest: string;
  // Runtime-owned execution mode: a resumed durable intent may only reconcile the prior effect.
  // A missing receipt in `reconcile` mode is a fail-closed adapter outcome, never permission to
  // issue a second external tool call.
  operation: 'issue' | 'reconcile';
}>;

// A reconciliation adapter may know that it cannot recover a prior effect receipt after a
// restart. This is deliberately distinct from an ordinary tool failure: the RunLoop must retain
// its durable intent and fail closed rather than recording a fabricated settled witness.
export const trustedToolEffectReceiptUnavailableSchema = z.strictObject({
  ok: z.literal(false),
  error: z.string().min(1).max(512),
  code: z.literal('transient'),
  receipt_status: z.literal('unavailable'),
});
export type TrustedToolEffectReceiptUnavailable = z.infer<
  typeof trustedToolEffectReceiptUnavailableSchema
>;

export type TrustedToolExecutionResult<Result> =
  | ToolResult<Result>
  | TrustedToolEffectReceiptUnavailable;

// ADR-0049 accepted amendment: source_taint is a REQUIRED field on external-origin tool
// results (web, document, MCP, connector, calendar/email body text), carried 'external'
// end-to-end. The refine pins the stamp: an absent OR null stamp on an external-origin
// result would launder taint, so both are parse failures. The taint vocabulary is
// single-owned by memory/sanitise. Failure text can be provider-controlled too, so the external
// failure arm is stamped and cannot silently become trusted diagnostic context.
export const externalToolResultSchema = <Data extends z.ZodType>(dataSchema: Data) =>
  z.discriminatedUnion('ok', [
    z.strictObject({
      ok: z.literal(true),
      data: dataSchema,
      card: waldoCardSchema.optional(),
      source_taint: sourceTaintSchema.refine(isExternalSourceTaint, {
        error: "external-origin results are stamped 'external'; a null stamp launders taint",
      }),
    }),
    z.strictObject({
      ok: z.literal(false),
      error: z.string().min(1),
      code: errorCodeSchema,
      source_taint: z.literal('external'),
      connect: connectIntentSchema.optional(),
      blocked: rungBlockedOutcomeSchema.optional(),
      fix: toolResultFixSchema.optional(),
    }),
  ]);

// The three general-agent tools ship in V1 only WITH the taint gate (ADR-0049): if the gate
// has not landed, these are blocked from execution even with handlers implemented. Their
// results validate through externalToolResultSchema.
export const GENERAL_AGENT_TOOLS: readonly ToolName[] = [
  'web_search',
  'read_document',
  'call_mcp_tool',
];

// External-origin result classification is broader than the general-agent discovery cluster:
// calendar, communication, task, and connector reads also carry provider-controlled text, and
// read_tool_output serves slices of stored external results (guarded before storage). Keeping
// the complete set here makes a null taint stamp unrepresentable at the dispatcher boundary.
export const EXTERNAL_ORIGIN_TOOLS: readonly ToolName[] = [
  'query_calendar',
  // query_phone_calendar: titles and places on the phone's calendars are other people's words, as on a connected calendar.
  'query_phone_calendar',
  'query_availability',
  'get_communication',
  'search_communication',
  'search_contacts',
  'read_thread',
  // read_mail_attachment: a file someone attached to a mail is their words.
  'read_mail_attachment',
  'get_tasks',
  'web_search',
  'read_document',
  'call_mcp_tool',
  'read_mcp_tool',
  // search_mcp_tools: tool names, titles and descriptions are the connected server's own text.
  'search_mcp_tools',
  'read_drive',
  'read_tool_output',
  'read_artifact',
  // workspace files hold owner uploads and agent text that can quote provider content; names and bodies are data.
  'workspace_list',
  'workspace_read',
  'workspace_search',
  'browse_page',
  'browse_act',
  // delegate_task: child handbacks carry whatever the child read (web, connector text), so the
  // summary - and its failure text - is externally influenced and stamped 'external' end-to-end.
  'delegate_task',
  // findings are stored web text about the owner; reading them back keeps the taint they arrived with.
  'list_owner_findings',
];

// Tools whose result is outside text on some calls only: each result carries its own stamp, and the dispatcher accepts
// either. raise_approval: its list shows card text Waldo raised while working with outside text, such as an MCP card.
// extract_archive: an archive the owner sent themselves is their own material, so its listing does not taint the turn and
// their "unzip this" holds across the follow-up calls a large archive needs; any other archive (a forward, a mail
// attachment, Waldo's own output) is outside text. get_weather: a forecast is the weather provider's text; a refusal or
// "unavailable" is Waldo's own words. search_episodes: only the owner's own words are theirs; a Waldo reply, a quote, a
// forward, a transcript or a linked note may carry someone else's words.
// search_history: a run, task or card summary records nothing of where its words came from, so any entry is outside text.
// read_memory: a note the owner stated is theirs; one saved while reading outside content, by a background pass, from an
// import, or with no recorded origin is not. list_reminders: a reminder set while reading outside content may carry its words.
// list_health_logs: so may a meal or workout logged while reading outside content.
// read_notes, memory_files: Waldo's own notes and files are outside text where a run that had read someone else's words wrote them.
// skills_load: a reviewed skill and one Waldo or the owner wrote are their own words; one Waldo wrote after reading outside
// content may carry that content's words.
// list_loops: a mail follow-up's title was written from someone else's mail, and Waldo's own follow-up set after reading
// outside content may carry its words.
// read_import: a memory or notes document the owner gave (uploaded or pasted) is their own import; a chat export's titles are
// the other assistant's words, and the owner's own messages there may paste anyone's.
export const VARYING_ORIGIN_TOOLS: readonly ToolName[] = ['raise_approval', 'extract_archive', 'get_weather', 'search_episodes', 'search_history', 'read_memory', 'list_reminders', 'list_health_logs', 'read_notes', 'memory_files', 'whats_new_since', 'person_view', 'read_import', 'skills_load', 'list_loops'];

// A privileged action is any DIRECT external mutation or send (ADR-0049) — the conservative
// superset the taint gate blocks, in tool-union order: the memory/Scribe write, execute_action,
// external send_message, the MCP write bridge, and every message mutation. Amendment (owner
// decision 2026-09-25): draft_email leaves the privileged class - a Gmail draft is a reviewable
// artifact, not a send (the owner sends it himself in Gmail), and the chat path never wired the
// approval door, so gating silently halted every chat draft.
// ADR-0049 defines the class as "any external mutation or send" and requires a
// tainted web/MCP result that asks Waldo to mutate a message/task/thread to route through
// propose_action or block — never direct execution; the message and MCP-write members
// are exactly what a narrower reading would have leaked.
// propose_action is absent — it IS the human-confirm route the gate falls back to.
// execute_code is absent because ADR-0050 gives it zero ACLs (undispatchable). That exclusion
// holds ONLY while it is unreachable: any change granting it an ACL MUST add it here in
// the same change (pinned by handler.test's zero-ACL coupling guard).
export const PRIVILEGED_ACTION_TOOLS: readonly ToolName[] = [
  'execute_action',
  'send_message',
  'call_mcp_tool',
  'delete_message',
  'restore_message',
  // Changing durable procedure availability is owner-controlled, never provider-authorized.
  'skills_install',
  'skills_disable',
  'use_mac',
];

// The single authority of the ADR-0049 taint gate, pure so hook and dispatcher share one law:
// a privileged action whose arguments derive from external-tainted content routes through
// propose_action (human confirm) or blocks — never direct execution. It is a composition, not
// a bare taint check: the external-taint primitive is single-owned by memory/sanitise, and a
// tool is gated only when it is BOTH tainted AND privileged — so a tainted read (get_crs,
// web_search, read_document) is always allowed. Which of propose_action / block the dispatcher
// picks per tool is its decision; that it can never pick direct execution is this contract.
export function taintGateBlocksDirectExecution(tool: ToolName, taint: SourceTaint): boolean {
  return isExternalSourceTaint(taint) && PRIVILEGED_ACTION_TOOLS.includes(tool);
}

// ADR-0008 conformance rule, deterministic: a handler's trigger_allowlist is the
// per-handler inverse of TOOL_PERMISSIONS — name ∈ TOOL_PERMISSIONS[t] exactly when
// t ∈ trigger_allowlist. A handler claiming a trigger its ACL denies, or hiding one it
// grants, is contract drift.
export function handlerAllowlistMatchesAcl(
  name: ToolName,
  trigger_allowlist: readonly TriggerType[],
): boolean {
  return triggerTypeSchema.options.every(
    (trigger) => TOOL_PERMISSIONS[trigger].includes(name) === trigger_allowlist.includes(trigger),
  );
}

// Whether a handler can serve the owner at all, from deterministic host facts only (granted account scopes, deploy
// configuration), never a reading of the message. A tool missing an account feature reports the connect intent a call
// would return. Hosts check once per turn and keep the tool when the check fails; call-time auth still gates every call.
export type ToolEligibility = Readonly<
  | { ok: true }
  | { ok: false; reason: 'not_configured' }
  | { ok: false; reason: 'not_connected'; connect: ConnectIntent }
>;

// The ToolHandler seam (ADR-0029): name is the key the dispatcher routes on, typed as the
// union so drift is a compile error; schema validates args at PreToolUse priority 200 and
// autonomy_gated routes through the priority-300 gate (ADR-0032, ADR-0018) before
// execution. Ctx is the InvocationContext contract owned by a later runtime wave;
// genericity keeps this a static type rather than a Zod schema, like HookHandler.
export interface ToolHandler<Args, Result, Ctx> {
  name: ToolName;
  description: string;
  schema: z.ZodType<Args>;
  trigger_allowlist: readonly TriggerType[];
  autonomy_gated: boolean;
  // mutates_state marks calls whose success changes state a repeated identical read would
  // observe: desk proposals, external writes/sends, internal state changes. The tool loop
  // keys its no-progress epoch reset on autonomy_gated || mutates_state so live mutation
  // handlers (which are desk-routed, not privilege-gated) still open a new epoch.
  mutates_state?: true;
  // requires_connector marks a handler that cannot run without a live connector (for example a Google account).
  // The host derives the connector_backed list for ACL intersection from this declaration, never from a host-supplied
  // list that can be omitted (see connectorBackedTools in tools/acl-intersection.ts).
  requires_connector?: true;
  // turn_only_output marks a result that may hold the owner's health values: it reaches the model in the turn that
  // asked and nowhere else. The cross-turn tool ledger and the unfinished-turn flush record a content-free line for it.
  turn_only_output?: true;
  // proposal_only marks a handler that never performs its effect: it only raises the owner's approval card, which
  // carries the exact effect and performs it on Do it. The taint gate admits such a call with external arguments
  // (core build plan H-2), because that card is the human confirm ADR-0049 requires. The dispatcher reads it per call
  // from the handler it routes to, so a tool name alone never earns it.
  proposal_only?: true;
  // takes_why marks a proposing handler offered the optional `why` argument ("Why this changed"). The dispatcher takes it off
  // the call before the arguments are checked and hands it on as claimedWhy, so it is never part of what the owner approves.
  takes_why?: true;
  // turn_bound marks a handler that runs only inside the live turn that called it (its run scope, an open browser session,
  // a selection for that turn). An approval runs after the turn has ended, so such a call is never put on an approval card.
  turn_bound?: true;
  // spill: the view shown in place of a result too long to show, which is stored behind read_tool_output. It names every
  // item with its id and a short summary, so the model sees the whole result and reads back only the part it needs.
  // A view longer than TOOL_SPILL_VIEW_MAX_CHARS as JSON is no summary, and the stored result's first characters are shown
  // instead, as when spill is absent. The view is built from the whole result, so it is shown even when the store kept only
  // the start of it; the result then says what read_tool_output cannot reach.
  spill?(data: Result): unknown;
  // Absent means always eligible (connect_service must stay offered so an owner can connect).
  eligible?(): ToolEligibility | Promise<ToolEligibility>;
  handle(args: Args, ctx: Ctx): Promise<ToolResult<Result>>;
  idempotentOnKey?: true;
  executeOrReconcile?(
    args: Args,
    ctx: Ctx,
    effect: TrustedToolEffect,
  ): Promise<TrustedToolExecutionResult<Result>>;
  // Key-only recovery is intentionally separate from issue execution: it receives no original
  // arguments or invocation context and must return the adapter-held receipt or a typed
  // unavailable outcome.
  reconcileTrustedEffect?(
    effect: TrustedToolEffect,
  ): Promise<TrustedToolExecutionResult<Result>>;
}
