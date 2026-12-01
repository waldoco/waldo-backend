import { numericHealthIn } from '../scribe/sanitiser';
import type {
  BrowserTaskCommand,
  CanaryTokens,
  ErrorCode,
  HookEvent,
  HookHandler,
  HookPayload,
  HookResult,
  SanitiseFailureReason,
  SanitiseDestination,
  SanitiseInput,
  SanitiseResult,
  SessionState,
  SourceTaint,
  ToolError,
  ToolName,
  TriggerType,
} from '@waldo/contracts';
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  taskProfileSchema,
  toolError,
  POST_TOOL_USE_PRIORITIES,
  PRE_TOOL_USE_PRIORITIES,
  PRIVILEGED_ACTION_TOOLS,
  buildSessionState,
  callMcpToolArgsSchema,
  searchMcpToolsArgsSchema,
  canaryTokensSchema,
  createThreadArgsSchema,
  deleteMessageArgsSchema,
  draftDocumentArgsSchema,
  draftEmailArgsSchema,
  sendEmailArgsSchema,
  sendAgentMailArgsSchema,
  executeActionArgsSchema,
  executeCodeArgsSchema,
  createArtifactArgsSchema,
  getCommunicationArgsSchema,
  readThreadArgsSchema,
  readMailAttachmentArgsSchema,
  weighMailArgsSchema,
  searchCommunicationArgsSchema,
  searchContactsArgsSchema,
  listArtifactsArgsSchema,
  readArtifactArgsSchema,
  skillsListArgsSchema, skillsVersionArgsSchema,
  workspaceListArgsSchema,
  workspaceReadArgsSchema,
  workspaceSearchArgsSchema,
  workspaceWriteArgsSchema,
  workspaceRenderArgsSchema, extractArchiveArgsSchema,
  reviseArtifactArgsSchema, restoreArtifactArgsSchema, exportArtifactArgsSchema,
  getContextArgsSchema,
  queryAvailabilityArgsSchema,
  getCrsArgsSchema,
  getHealthArgsSchema,
  getScreenTimeArgsSchema,
  getDeviceContextArgsSchema,
  queryPhoneCalendarArgsSchema,
  getWeatherArgsSchema,
  getMasterMetricsArgsSchema,
  getTasksArgsSchema,
  readDriveArgsSchema,
  hookEventSchema,
  hookPayloadSchema,
  hookResultSchema,
  proposeActionArgsSchema,
  proposeScheduleArgsSchema,
  connectServiceArgsSchema,
  sendConsoleLinkArgsSchema,
  connectAppArgsSchema,
  sendProgressNoteArgsSchema,
  ownerMessageHeardArgsSchema,
  reactToMessageArgsSchema,
  offerRepliesArgsSchema,
  endRunArgsSchema,
  showChartArgsSchema,
  showHealthChartArgsSchema,
  attachFileArgsSchema,
  queryCalendarArgsSchema,
  readDocumentArgsSchema,
  readToolOutputArgsSchema,
  readMemoryArgsSchema,
  restoreMessageArgsSchema,
  sanitiseInputSchema,
  sanitiseResultSchema,
  searchEpisodesArgsSchema,
  searchHistoryArgsSchema,
  searchToolsArgsSchema,
  sendMessageArgsSchema,
  useMacArgsSchema,
  browseActArgsSchema, delegateTaskArgsSchema, startTaskArgsSchema, cancelTaskArgsSchema, checkTaskArgsSchema, steerTaskArgsSchema,
  browsePageArgsSchema,
  cancelReminderArgsSchema,
  cancelStandingOrderArgsSchema,
  proposeStandingGrantArgsSchema,
  revokeStandingGrantArgsSchema,
  pauseAutonomyArgsSchema,
  closeLoopArgsSchema,
  raiseApprovalArgsSchema,
  approveShownArgsSchema,
  closeResponsibilityArgsSchema,
  listResponsibilitiesArgsSchema,
  trackResponsibilityArgsSchema,
  updateTodoArgsSchema,
  listHealthLogsArgsSchema,
  deleteHealthLogArgsSchema,
  setSleepNeedArgsSchema,
  trackMedicationArgsSchema,
  logMedicationArgsSchema,
  listMedicationsArgsSchema,
  stopMedicationArgsSchema,
  listRemindersArgsSchema,
  listStandingOrdersArgsSchema,
  logMealArgsSchema,
  logWorkoutArgsSchema,
  openLoopArgsSchema,
  readNotesArgsSchema,
  whatsNewSinceArgsSchema,
  personViewArgsSchema,
  deviceDayArgsSchema,
  getHealthBaselinesArgsSchema, queryHealthArgsSchema, setHealthBaselineArgsSchema,
  requestPhoneSyncArgsSchema,
  rewriteNotesArgsSchema,
  memoryFilesArgsSchema,
  writeHomeCardArgsSchema,
  proposeCalendarChangeArgsSchema,
  proposeCalendarPlanArgsSchema,
  proposeGoogleTaskChangeArgsSchema,
  setProactivityArgsSchema,
  setSchedulePreferenceArgsSchema,
  setReminderArgsSchema,
  setStandingOrderArgsSchema,
  setQuestArgsSchema,
  setExperimentArgsSchema,
  reviewExperimentArgsSchema,
  sessionStateSchema,
  sessionToolAllowed,
  sourceTaintSchema,
  isExternalSourceTaint,
  taintGateBlocksDirectExecution,
  toolNameSchema,
  triggerTypeSchema,
  rememberArgsSchema,
  forgetMemoryArgsSchema,
  updateTaskArgsSchema,
  updateThreadTopicsArgsSchema,
  webSearchArgsSchema,
  writeSheetCellArgsSchema,
  writeTaskArgsSchema,
  archiveThreadArgsSchema,
  recordOwnerFindingArgsSchema,
  readImportArgsSchema,
  importMemoriesArgsSchema,
  listOwnerFindingsArgsSchema,
} from '@waldo/contracts';
import { EGRESS_TARGET_PATHS, OPEN_PUBLIC, OPEN_PUBLIC_TOOLS, evaluateDeclaredEgress } from './egress-policy';
import { TOOL_RECORDS, type ToolRecord } from '../tools/records';
import { holdsEgress, TASK_PROFILE_SPECS } from '../tasks/profile-tools';
import { actsOnOutside } from '../tools/run-authority';
import { ownerStatedMinutes, type MemoryOwnerTurn } from '../tools/owner-words';

export type HookRegistry<Ctx> = readonly HookHandler<Ctx>[];

type MaybePromise<T> = T | Promise<T>;

type HookDecision =
  | boolean
  | { ok: true }
  | { ok: false; reason: string; code?: ErrorCode };

type ToolArgSchema = {
  safeParse(input: unknown): { success: boolean };
  toJSONSchema(): unknown;
};

export type HookRuntimeContext = {
  authenticatedUserId?: string | null;
  trigger: TriggerType;
  canaryTokens?: CanaryTokens;
  now?: () => number;
  session?: SessionState;
  rateLimitCheck?: (input: {
    event: HookEvent;
    trigger: TriggerType;
    tool?: ToolName;
  }) => MaybePromise<HookDecision>;
  hasApproval?: (input: {
    tool: ToolName;
    args: unknown;
    session: SessionState | null;
  }) => MaybePromise<boolean>;
  sourceTaint: SourceTaint;
  toolArgSourceTaint: SourceTaint;
  // An owner-approved tainted action (the propose_action card): the dispatcher verifies the call's tool and argument
  // digest against it before any hook runs, so the autonomy gate may admit exactly that call despite the taint.
  approvedTaintedAction?: Readonly<{ tool: ToolName; args_digest: string }>;
  // Set by the dispatcher for one call whose handler declares proposal_only: the call only raises the owner's card.
  proposalOnlyCall?: ToolName;
  // The owner's loop store: whether a loop is bound to an observed mail source. Unwired, every tainted close is the owner's.
  loopIsSourceBound?: (id: string) => MaybePromise<boolean>;
  // The owner's loop store: whether an open loop's due time is behind the owner's clock. Unwired, no loop has passed.
  loopHasPassed?: (id: string) => MaybePromise<boolean>;
  // Set by the host only while a run Waldo started may leave itself a follow-up (MODEL_SET_WAKES): such an open_loop, with no
  // mail source, is Waldo's own note. It keeps the run's taint, wakes only a check-back that reads and cards, is bounded by
  // the loop book, and its title never reaches an owner prompt after outside text (openLoopsPrompt).
  waldoOwnFollowUp?: () => boolean;
  // UNDOABLE_INWARD: a record that names its way back runs without a card in any run (tools/records.ts undo).
  undoableInward?: boolean;
  // UNDOABLE_INWARD's runaway backstop, read on every call: false once a day's reminders set after outside text reach it, and the
  // change then goes on the owner's card.
  undoableRoom?: () => boolean;
  // Set by the host on a turn the owner's own message started, quotes and forwards included: its reply goes to the owner.
  ownerInitiated?: boolean;
  // A reminder the owner set on their own words, firing: their ask, made earlier. Only the owner_inward exemption reads it.
  ownerAskedInward?: boolean;
  // Set by the tool loop: whether a text stands word for word in what the run has read or in the owner's message. Unwired,
  // nothing does, so every link counts as one Waldo put together.
  inContext?: (text: string) => boolean;
  // Set by the task brain on a worker's call. A worker's reach was settled when its job started (its profile, and the owner's
  // card on a brief written after outside content), so the outside-link rule does not apply to its calls.
  taskWorker?: boolean;
  egressAllowlist?: readonly string[];
  sanitise?: (input: SanitiseInput) => MaybePromise<SanitiseResult>;
  // Typed store provenance from the dispatcher/store boundary (owner review on #212): the
  // provider verifies a stored-output id here before any receipt may promise read_tool_output.
  // Structural shape avoids a hooks->conversation import; inMemoryToolOutputStore satisfies it.
  toolOutputStore?: Readonly<{
    stat(id: string): Readonly<{ id: string; stored_chars: number; original_chars: number; truncated: boolean; call_id?: string }> | null;
  }>;
};

const ok = (): HookResult => ({ ok: true });

const halt = (reason: string, code: ErrorCode): HookResult => ({
  ok: false,
  halt: true,
  reason,
  code,
});

export const TOOL_ARG_SCHEMAS: Partial<Record<ToolName, ToolArgSchema>> = Object.freeze({
  use_mac: useMacArgsSchema,
  get_crs: getCrsArgsSchema,
  get_health: getHealthArgsSchema,
  get_screen_time: getScreenTimeArgsSchema,
  get_device_context: getDeviceContextArgsSchema,
  query_phone_calendar: queryPhoneCalendarArgsSchema,
  get_weather: getWeatherArgsSchema,
  connect_service: connectServiceArgsSchema,
  send_console_link: sendConsoleLinkArgsSchema,
  connect_app: connectAppArgsSchema,
  send_progress_note: sendProgressNoteArgsSchema,
  owner_message_heard: ownerMessageHeardArgsSchema,
  attach_file: attachFileArgsSchema,
  react_to_message: reactToMessageArgsSchema,
  offer_replies: offerRepliesArgsSchema,
  end_run: endRunArgsSchema,
  show_chart: showChartArgsSchema,
  show_health_chart: showHealthChartArgsSchema,
  query_calendar: queryCalendarArgsSchema,
  get_communication: getCommunicationArgsSchema,
  search_communication: searchCommunicationArgsSchema,
  search_contacts: searchContactsArgsSchema,
  read_thread: readThreadArgsSchema,
  read_mail_attachment: readMailAttachmentArgsSchema,
  weigh_mail: weighMailArgsSchema,
  create_artifact: createArtifactArgsSchema,
  revise_artifact: reviseArtifactArgsSchema,
  restore_artifact: restoreArtifactArgsSchema,
  export_artifact: exportArtifactArgsSchema,
  list_artifacts: listArtifactsArgsSchema,
  read_artifact: readArtifactArgsSchema,
  skills_list: skillsListArgsSchema,
  skills_install: skillsVersionArgsSchema,
  skills_disable: skillsVersionArgsSchema,
  skills_load: skillsVersionArgsSchema,
  workspace_list: workspaceListArgsSchema,
  workspace_read: workspaceReadArgsSchema,
  workspace_search: workspaceSearchArgsSchema,
  workspace_write: workspaceWriteArgsSchema,
  workspace_render: workspaceRenderArgsSchema,
  extract_archive: extractArchiveArgsSchema,
  get_tasks: getTasksArgsSchema,
  get_master_metrics: getMasterMetricsArgsSchema,
  get_context: getContextArgsSchema,
  query_availability: queryAvailabilityArgsSchema,
  read_memory: readMemoryArgsSchema,
  remember: rememberArgsSchema,
  forget_memory: forgetMemoryArgsSchema,
  search_episodes: searchEpisodesArgsSchema,
  search_history: searchHistoryArgsSchema,
  propose_action: proposeActionArgsSchema,
  execute_action: executeActionArgsSchema,
  send_message: sendMessageArgsSchema,
  web_search: webSearchArgsSchema,
  read_document: readDocumentArgsSchema,
  read_tool_output: readToolOutputArgsSchema,
  call_mcp_tool: callMcpToolArgsSchema,
  read_mcp_tool: callMcpToolArgsSchema,
  search_mcp_tools: searchMcpToolsArgsSchema,
  read_drive: readDriveArgsSchema,
  write_task: writeTaskArgsSchema,
  update_task: updateTaskArgsSchema,
  draft_document: draftDocumentArgsSchema,
  draft_email: draftEmailArgsSchema,
  send_email: sendEmailArgsSchema,
  send_agent_mail: sendAgentMailArgsSchema,
  propose_schedule: proposeScheduleArgsSchema,
  write_sheet_cell: writeSheetCellArgsSchema,
  execute_code: executeCodeArgsSchema,
  create_thread: createThreadArgsSchema,
  delete_message: deleteMessageArgsSchema,
  restore_message: restoreMessageArgsSchema,
  archive_thread: archiveThreadArgsSchema,
  update_thread_topics: updateThreadTopicsArgsSchema,
  search_tools: searchToolsArgsSchema,
  // Chat tools shipped without these entries died at tool_arg_zod_validate ("tool args schema
  // unavailable") on every dispatch - silent live breakage the L1 scenario harness caught.
  set_reminder: setReminderArgsSchema,
  list_reminders: listRemindersArgsSchema,
  cancel_reminder: cancelReminderArgsSchema,
  log_meal: logMealArgsSchema,
  log_workout: logWorkoutArgsSchema,
  list_health_logs: listHealthLogsArgsSchema,
  delete_health_log: deleteHealthLogArgsSchema,
  set_sleep_need: setSleepNeedArgsSchema,
  track_medication: trackMedicationArgsSchema,
  log_medication: logMedicationArgsSchema,
  list_medications: listMedicationsArgsSchema,
  stop_medication: stopMedicationArgsSchema,
  set_standing_order: setStandingOrderArgsSchema,
  set_quest: setQuestArgsSchema,
  set_experiment: setExperimentArgsSchema,
  review_experiment: reviewExperimentArgsSchema,
  list_standing_orders: listStandingOrdersArgsSchema,
  cancel_standing_order: cancelStandingOrderArgsSchema,
  propose_standing_grant: proposeStandingGrantArgsSchema,
  revoke_standing_grant: revokeStandingGrantArgsSchema,
  pause_autonomy: pauseAutonomyArgsSchema,
  propose_calendar_change: proposeCalendarChangeArgsSchema,
  propose_calendar_plan: proposeCalendarPlanArgsSchema,
  propose_google_task_change: proposeGoogleTaskChangeArgsSchema,
  open_loop: openLoopArgsSchema,
  close_loop: closeLoopArgsSchema,
  read_notes: readNotesArgsSchema,
  whats_new_since: whatsNewSinceArgsSchema,
  person_view: personViewArgsSchema,
  device_day: deviceDayArgsSchema,
  get_health_baselines: getHealthBaselinesArgsSchema,
  query_health: queryHealthArgsSchema,
  set_health_baseline: setHealthBaselineArgsSchema,
  request_phone_sync: requestPhoneSyncArgsSchema,
  rewrite_notes: rewriteNotesArgsSchema,
  memory_files: memoryFilesArgsSchema,
  write_home_card: writeHomeCardArgsSchema,
  raise_approval: raiseApprovalArgsSchema,
  approve_shown: approveShownArgsSchema,
  track_responsibility: trackResponsibilityArgsSchema,
  update_todo: updateTodoArgsSchema,
  list_responsibilities: listResponsibilitiesArgsSchema,
  close_responsibility: closeResponsibilityArgsSchema,
  set_proactivity: setProactivityArgsSchema,
  set_schedule_preference: setSchedulePreferenceArgsSchema,
  browse_page: browsePageArgsSchema,
  browse_act: browseActArgsSchema,
  delegate_task: delegateTaskArgsSchema,
  start_task: startTaskArgsSchema,
  cancel_task: cancelTaskArgsSchema,
  check_task: checkTaskArgsSchema,
  steer_task: steerTaskArgsSchema,
  record_owner_finding: recordOwnerFindingArgsSchema,
  read_import: readImportArgsSchema,
  import_memories: importMemoriesArgsSchema,
  list_owner_findings: listOwnerFindingsArgsSchema,
});

export const jwtValidateHook: HookHandler<HookRuntimeContext> = {
  name: 'jwt_validate',
  event: 'OnInvocationStart',
  priority: 100,
  async handle(_payload, ctx) {
    if (typeof ctx.authenticatedUserId !== 'string' || ctx.authenticatedUserId.length === 0) {
      return halt('authenticated user missing', 'auth_failed');
    }

    return ok();
  },
};

export const rateLimitCheckHook: HookHandler<HookRuntimeContext> = {
  name: 'rate_limit_check',
  event: 'OnInvocationStart',
  priority: 200,
  async handle(payload, ctx) {
    const trigger = parseTrigger(ctx);
    if (!trigger.parsed) {
      return trigger.result;
    }

    if (ctx.rateLimitCheck === undefined) {
      return halt('rate limit check unavailable', 'transient');
    }

    try {
      return decisionToHookResult(
        await ctx.rateLimitCheck({ event: payload.event, trigger: trigger.data }),
        'rate limit denied',
        'rate_limited',
      );
    } catch {
      return halt('rate limit check failed', 'transient');
    }
  },
};

export const sessionResetHook: HookHandler<HookRuntimeContext> = {
  name: 'session_reset',
  event: 'OnInvocationStart',
  priority: 400,
  async handle(_payload, ctx) {
    const trigger = parseTrigger(ctx);
    if (!trigger.parsed) {
      return trigger.result;
    }

    const canaryTokens = canaryTokensSchema.safeParse(ctx.canaryTokens);
    if (!canaryTokens.success) {
      return halt('canary tokens unavailable', 'transient');
    }

    if (ctx.now === undefined) {
      return halt('runtime clock unavailable', 'transient');
    }

    const startedAt = ctx.now();
    if (!Number.isInteger(startedAt) || startedAt < 0) {
      return halt('runtime clock invalid', 'transient');
    }

    ctx.session = buildSessionState({
      trigger: trigger.data,
      canary_tokens: canaryTokens.data,
      started_at: startedAt,
    });

    return ok();
  },
};

export const aclCheckHook: HookHandler<HookRuntimeContext> = {
  name: 'acl_check',
  event: 'PreToolUse',
  priority: PRE_TOOL_USE_PRIORITIES.tool_in_acl_check,
  async handle(payload, ctx) {
    if (payload.event !== 'PreToolUse') {
      return ok();
    }

    const tool = parseToolName(payload.tool);
    if (!tool.parsed) {
      return tool.result;
    }

    const session = parseSession(ctx);
    if (!session.parsed) {
      return session.result;
    }

    if (!sessionToolAllowed(session.data, tool.data)) {
      return halt('tool outside trigger ACL', 'forbidden');
    }

    return ok();
  },
};

export const toolArgZodValidateHook: HookHandler<HookRuntimeContext> = {
  name: 'tool_arg_zod_validate',
  event: 'PreToolUse',
  priority: PRE_TOOL_USE_PRIORITIES.tool_arg_zod_validate,
  async handle(payload) {
    if (payload.event !== 'PreToolUse') {
      return ok();
    }

    const tool = parseToolName(payload.tool);
    if (!tool.parsed) {
      return tool.result;
    }

    const schema = TOOL_ARG_SCHEMAS[tool.data];
    if (schema === undefined) {
      return halt('tool args schema unavailable', 'invalid_args');
    }

    const parsed = schema.safeParse(payload.args);
    if (!parsed.success) {
      return halt(invalidArgumentsCause((parsed as { success: false; error: { issues: readonly ArgumentIssue[] } }).error.issues), 'invalid_args');
    }

    return ok();
  },
};

export type ArgumentIssue = Readonly<{ path: ReadonlyArray<PropertyKey>; message: string }>;
export const MAX_ARGUMENT_ISSUES = 6;
const MAX_ISSUE_PATH_CHARS = 80;
const MAX_ISSUE_MESSAGE_CHARS = 200;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

// The model's recovery path when its arguments miss a schema: the failing fields and what the schema expected there.
// Model-authored args are safe to echo, and zod's messages name types and bounds, not the values sent. A call with many
// bad fields names the first few and counts the rest, so the cause stays well inside the tool error cap.
export const invalidArgumentsCause = (issues: readonly ArgumentIssue[]): string => {
  const named = issues.slice(0, MAX_ARGUMENT_ISSUES)
    .map((issue) => `${clip(issue.path.map(String).join('.'), MAX_ISSUE_PATH_CHARS) || '(root)'}: ${clip(issue.message, MAX_ISSUE_MESSAGE_CHARS)}`);
  const more = issues.length > MAX_ARGUMENT_ISSUES ? [`and ${issues.length - MAX_ARGUMENT_ISSUES} more`] : [];
  // The datetime hint only when a datetime actually failed validation: appended blindly it
  // misleads the model on non-datetime errors (e.g. get_crs range_days > 90 hunts for a
  // UTC offset that was never the problem).
  const datetimeFailed = issues.some((issue) => /datetime|date|offset|ISO 8601/i.test(issue.message));
  const hint = datetimeFailed ? ' - datetimes need ISO 8601 with seconds and a UTC offset' : '';
  return `invalid tool arguments: ${[...named, ...more].join('; ')}; match the tool schema exactly${hint}`;
};

export const scribeSanitisePreToolUseHook: HookHandler<HookRuntimeContext> = {
  name: 'tool_arg_sanitise',
  event: 'PreToolUse',
  priority: PRE_TOOL_USE_PRIORITIES.tool_arg_sanitise,
  async handle(payload, ctx) {
    if (payload.event !== 'PreToolUse') return ok();
    const tool = parseToolName(payload.tool);
    if (!tool.parsed) return tool.result;
    const parsedTaint = sourceTaintSchema.safeParse(ctx.toolArgSourceTaint);
    if (!parsedTaint.success) return halt('tool argument taint invalid', 'invalid_args');
    // A run held as if it had read outside content has its arguments checked as one that has (no health reading leaves in them).
    const sourceTaint = { data: actsOnOutside(ctx) ? 'external' as const : parsedTaint.data };
    const destination = preToolUseDestination(tool.data);
    // draft_email/send_email/send_agent_mail args are executable: the recipient addresses ARE the call.
    // Redaction would corrupt them (the 2026-09-25 halt - [REDACTED_EMAIL] fails zod), so they
    // are checked (hard denies still halt fail-closed) but never rewritten.
    if (destination === 'draft_email') return checkExecutableArgs(payload.args, ctx, destination, sourceTaint.data);
    // The frozen call inside a proposal is executable too: it is checked here and again, at its own tool's
    // destination, when the approved call replays through this hook.
    if (tool.data === 'propose_action') return checkExecutableArgs(payload.args, ctx, destination, sourceTaint.data);
    if (tool.data === 'workspace_write') {
      // Private writes are executable data, including initial text and full replacements.
      // Preserve ordinary contact fields exactly; mandatory substitutions still refuse.
      return checkExecutableArgs(payload.args, ctx, destination, sourceTaint.data, new Set(['email','phone','address']));
    }
    const sanitized = await sanitiseCandidate(
      payload.args,
      ctx,
      destination,
      sourceTaint.data,
    );
    return sanitized.ok
      ? { ok: true, payload: { ...payload, args: sanitized.payload } }
      : sanitized.result;
  },
};

// Every external-tainted call that needs the owner is pointed at propose_action: the owner's approval replays exactly that
// call with the token the dispatcher verified. The proposal handler refuses what the host could never replay (use_mac, a
// tool outside its handler set, a handler bound to the live turn), so no dead card reaches the owner.
export const TAINT_NEEDS_APPROVAL_REASON = 'external-tainted action needs owner approval; propose it for approval with propose_action';

// A tool that takes only what the owner says directly is refused in a turn that has read outside text: it is neither run
// nor carded, so its arguments never reach the owner's ledger. The model is told to ask the owner instead.
export const TAINT_REFUSED_REASON = 'external-tainted call to an owner-statement tool';
export const TAINT_REFUSED_CAUSE = 'This is taken only from what the owner tells you directly, and this turn read an email, web page or other outside content, so nothing was done and no card was made. Ask the owner to tell you it in a message of their own.';
// With the call and its turn, a refusal that names unless_owner_stated lifts when the owner's own words in the message that
// started the turn hold the figure; without them (a card, a replay) it never does.
export const taintedCallRefused = (tool: ToolName, taint: SourceTaint, args?: unknown, ctx?: Pick<HookRuntimeContext, 'ownerInitiated' | 'authenticatedUserId'>): boolean => {
  const tainted = TOOL_RECORDS[tool].tainted;
  if (!isExternalSourceTaint(taint) || tainted === undefined || !('refused' in tainted)) return false;
  return tainted.unless_owner_stated !== 'minutes' || !ownerStatedFigure(args, ctx);
};
const ownerStatedFigure = (args: unknown, ctx: Pick<HookRuntimeContext, 'ownerInitiated' | 'authenticatedUserId'> | undefined): boolean => {
  const minutes = typeof args === 'object' && args !== null ? (args as { minutes?: unknown }).minutes : undefined;
  const turn = (ctx as { memoryTurn?: { ownerId?: unknown; current?: MemoryOwnerTurn } } | undefined)?.memoryTurn;
  return typeof minutes === 'number' && ctx?.ownerInitiated === true && turn?.current !== undefined && turn.ownerId === ctx.authenticatedUserId
    && ownerStatedMinutes(minutes, turn.current);
};

// The owner's ruling for a turn that has read outside text: every tool that changes something sends its change to the
// owner's card instead of running. A tool changes something when its receipt can back a claim, so the set is read from the
// tool's record, and a record without an exemption is carded. Privileged actions are carded by their own law first.
export const taintedCallNeedsOwnerApproval = async (
  tool: ToolName, taint: SourceTaint, args: unknown, ctx: Pick<HookRuntimeContext, 'loopIsSourceBound' | 'loopHasPassed' | 'ownerInitiated' | 'waldoOwnFollowUp' | 'ownerAskedInward' | 'undoableInward' | 'undoableRoom' | 'inContext' | 'taskWorker'>,
): Promise<boolean> => taintGateBlocksDirectExecution(tool, taint)
  || (isExternalSourceTaint(taint) && (reachesOut(tool, args, ctx) || await recordNeedsOwnerCard(tool, TOOL_RECORDS[tool], args, ctx)));

// The owner's ruling for a turn that has read outside content: a page opens only from a link that stands word for word in what
// the turn has read or in the owner's message (the link in the mail, a search result, a link the owner sent), because a link
// Waldo put together can carry the owner's data to wherever that content pointed. Search queries still run. Work handed on with
// a brief the model wrote and a way to the web (a child, a task whose worker reaches the web) goes on the owner's card. A steer
// needs no card: its handler takes the web from the task. A run Waldo started meets the stricter fence in the tool loop first
// (conversation/health-fence OUTSIDE_EGRESS_ERROR).
const REACHES_OUT: ReadonlySet<ToolName> = new Set(['browse_page', 'browse_act', 'start_task', 'delegate_task']);
// Every link a browser call goes to: a page's url, a typed browser step's goto, and an untyped step's url. A typed step's own
// url must be the task's current page (tools/live/browser-task), so it carries nothing new.
const linksOf = (tool: ToolName, args: unknown): readonly unknown[] => {
  const record = typeof args === 'object' && args !== null ? args as { url?: unknown; command?: { operation?: unknown; url?: unknown } } : {};
  if (tool === 'browse_page') return [record.url];
  if (tool !== 'browse_act') return [];
  if (record.command === undefined) return [record.url];
  return record.command.operation === 'goto' ? [record.command.url] : [];
};
const unseenLink = (tool: ToolName, args: unknown, ctx: Pick<HookRuntimeContext, 'inContext' | 'taskWorker'>): boolean =>
  ctx.taskWorker !== true && linksOf(tool, args).some((link) => !(typeof link === 'string' && ctx.inContext?.(link) === true));
const webTask = (tool: ToolName, args: unknown): boolean => {
  if (tool !== 'start_task') return false;
  const profile = taskProfileSchema.safeParse(typeof args === 'object' && args !== null ? (args as { profile?: unknown }).profile : undefined);
  return !profile.success || holdsEgress(TASK_PROFILE_SPECS[profile.data].tools);
};
const reachesOut = (tool: ToolName, args: unknown, ctx: Pick<HookRuntimeContext, 'inContext' | 'taskWorker'>): boolean =>
  ctx.taskWorker !== true && (tool === 'delegate_task' || webTask(tool, args) || unseenLink(tool, args, ctx));
// A run Waldo started holds the same rule whatever it has read: no owner is in it to have asked, and a line it was steered by
// (a stored note, an event) may be a stranger's even when nothing marked it.
export const waldoRunReachesOut = (tool: ToolName, args: unknown, ctx: Pick<HookRuntimeContext, 'inContext' | 'taskWorker'> & { runOrigin?: unknown }): boolean =>
  ctx.runOrigin === 'waldo' && reachesOut(tool, args, ctx);
export const TAINT_OUTSIDE_LINK_REASON = 'external-tainted call opens a link not seen word for word';
export const TAINT_OUTSIDE_LINK_CAUSE = 'This turn read outside content, and this link is not word for word in what it read or in the owner\'s message, so it was not opened. Open a link exactly as it appears there; for a link you put together, call propose_action with this exact call and the owner gets a card.';
export const TAINT_WEB_TASK_REASON = 'external-tainted background task can reach the web';
export const TAINT_WEB_TASK_CAUSE = 'This turn read outside content, so a task whose worker can reach the web needs the owner\'s card: you wrote its brief, and a worker could carry the owner\'s data to wherever that content pointed. A task with profile private (the owner\'s mail, calendar and files, no web) starts at once; otherwise call propose_action with this exact call and the owner gets a card.';

// UNDOABLE_INWARD's hard limits on a call that skips the card: a reminder that repeats spends a model run and a message each time
// it fires, so only a one-time reminder is undoable here; and a health number in what outside content asked for is never written
// from that path (the owner's 22 Oct ruling), so that call keeps its card.
const stringsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(stringsIn)
  : value !== null && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : [];
const undoableCall = (tool: ToolName, args: unknown): boolean => {
  const repeat = typeof args === 'object' && args !== null ? (args as { repeat?: unknown }).repeat : undefined;
  if (tool === 'set_reminder' && repeat !== undefined && repeat !== 'none') return false;
  return !stringsIn(args).some(text => numericHealthIn(text));
};

// One record's answer for a tainted call. own_card is not admitted here: the dispatcher admits it per call from the
// handler's proposal_only declaration, so the exemption holds only while the handler actually only proposes.
export const recordNeedsOwnerCard = async (
  tool: ToolName, record: Pick<ToolRecord, 'claim' | 'tainted'>, args: unknown, ctx: Pick<HookRuntimeContext, 'loopIsSourceBound' | 'loopHasPassed' | 'ownerInitiated' | 'waldoOwnFollowUp' | 'ownerAskedInward' | 'undoableInward' | 'undoableRoom'>,
): Promise<boolean> => {
  const tainted = record.tainted;
  if (record.claim === null || (tainted !== undefined && 'refused' in tainted)) return false;
  if (ctx.undoableInward === true && ctx.undoableRoom?.() !== false && tainted !== undefined && 'exempt' in tainted && tainted.undo !== undefined && undoableCall(tool, args)) return false;
  switch (tainted?.exempt) {
    case 'draft': case 'honest_origin': case 'instructions_only': return false;
    case 'narrows': return clearsEverything(tool, args);
    case 'source_bound': return !(await boundToObservedSource(tool, args, ctx)) && !(await passedOwnerLoop(tool, args, ctx));
    case 'commits_on_card': return !typedBrowserStep(tool, args);
    // The owner's own turn, or a reminder they set on their own words firing (their ask, made earlier). That ask covers writes
    // into their own space only, never work handed to a background worker, which may reach the web.
    case 'owner_inward': return !(ctx.ownerInitiated === true || (ctx.ownerAskedInward === true && !HANDS_WORK_ON.has(tool)));
    default: return true;
  }
};

const HANDS_WORK_ON: ReadonlySet<ToolName> = new Set(['start_task', 'steer_task']);

// A narrowing call that removes everything of its kind at once is carded: its receipt cannot name what it removed, so outside
// text could wipe the owner's reminders with nothing to set them again from. One by one, each receipt quotes what went.
const clearsEverything = (tool: ToolName, args: unknown): boolean =>
  tool === 'cancel_reminder' && typeof args === 'object' && args !== null && (args as { all?: unknown }).all === true;

// A loop bound to an observed mail source records that source, its title never enters a prompt as the owner's
// (openLoopsPrompt leaves source loops out of the owner's open loops), and it only checks back: it is the owner-enabled mail
// follow-through. An open names its source in the frozen arguments. A close names only an id, which cannot say whose loop
// it is, so the owner's loop store answers; unwired, or for an id it does not know, the loop is the owner's. Any other
// tool marked source_bound has no binding here and is carded.
const boundToObservedSource = async (tool: ToolName, args: unknown, ctx: Pick<HookRuntimeContext, 'loopIsSourceBound' | 'waldoOwnFollowUp'>): Promise<boolean> => {
  const record = typeof args === 'object' && args !== null ? args as { source_ref?: unknown; id?: unknown } : undefined;
  if (tool === 'open_loop') return typeof record?.source_ref === 'string' || (record?.source_ref === undefined && ctx.waldoOwnFollowUp?.() === true);
  if (tool === 'close_loop') return typeof record?.id === 'string' && ctx.loopIsSourceBound !== undefined && await ctx.loopIsSourceBound(record.id);
  return false;
};

// An owner's loop whose due time has passed closes without a card, as narrows does: outside text can at worst make Waldo stop
// checking back on something already behind the owner, the reply lists the close with the loop's title and due time
// (conversation/inward-receipts), so the owner can have it opened again. A loop still ahead closes only from their card.
const passedOwnerLoop = async (tool: ToolName, args: unknown, ctx: Pick<HookRuntimeContext, 'loopHasPassed'>): Promise<boolean> => {
  const id = tool === 'close_loop' && typeof args === 'object' && args !== null ? (args as { id?: unknown }).id : undefined;
  return typeof id === 'string' && ctx.loopHasPassed !== undefined && await ctx.loopHasPassed(id);
};

// The typed browse_act operations that commit nothing: the owner's browser host sends no request but GET or HEAD and holds a
// native submit for the owner's browser card, so these change only Waldo's own page and session. prepare_submit raises that
// card; cancel ends Waldo's own session; owner_login hands the page to the owner, who signs in themselves on the console,
// and resume_owner_login reads the result. Any other operation is carded: a download saves into the owner's workspace, and
// an operation added later is carded until it is named here. A call with no typed command takes the legacy path, whose stop
// before a commit is a model's judgment, so it is carded too.
// What remains: a step can still follow a GET link on an allowed origin, and a link that acts on GET (unsubscribe, confirm,
// cancel) still acts.
export const NON_COMMITTING_BROWSER_OPERATIONS: readonly BrowserTaskCommand['operation'][] = [
  'goto', 'back', 'click', 'type', 'fill', 'select', 'set_checked', 'scroll', 'read', 'wait', 'inspect', 'screenshot', 'verify',
  'open_tab', 'switch_tab', 'close_tab', 'prepare_submit', 'cancel', 'owner_login', 'resume_owner_login',
];
const typedBrowserStep = (tool: ToolName, args: unknown): boolean => {
  const command = tool === 'browse_act' && typeof args === 'object' && args !== null ? (args as { command?: unknown }).command : undefined;
  const operation = typeof command === 'object' && command !== null ? (command as { operation?: unknown }).operation : undefined;
  return (NON_COMMITTING_BROWSER_OPERATIONS as readonly unknown[]).includes(operation);
};

export const autonomyGateCheckHook: HookHandler<HookRuntimeContext> = {
  name: 'autonomy_gate_check',
  event: 'PreToolUse',
  priority: PRE_TOOL_USE_PRIORITIES.autonomy_gate_check,
  async handle(payload, ctx) {
    if (payload.event !== 'PreToolUse') {
      return ok();
    }

    const tool = parseToolName(payload.tool);
    if (!tool.parsed) {
      return tool.result;
    }

    if (!PRIVILEGED_ACTION_TOOLS.includes(tool.data) && TOOL_RECORDS[tool.data].claim === null && !REACHES_OUT.has(tool.data)) {
      return ok();
    }

    const sourceTaint = sourceTaintSchema.safeParse(ctx.toolArgSourceTaint);
    if (!sourceTaint.success) {
      return halt('tool argument taint invalid', 'invalid_args');
    }

    // A run held as if it had read outside content meets the gate as one that has, whatever its mark says so far.
    const gateTaint = actsOnOutside(ctx) || waldoRunReachesOut(tool.data, payload.args, ctx) ? 'external' as const : sourceTaint.data;
    if (taintedCallRefused(tool.data, gateTaint, payload.args, ctx)) return halt(TAINT_REFUSED_REASON, 'forbidden');

    // Two calls pass with tainted arguments: the owner-approved replay of a frozen call, and a call whose handler only
    // raises the owner's card. Neither executes anything the owner has not seen.
    if (ctx.approvedTaintedAction?.tool !== tool.data && ctx.proposalOnlyCall !== tool.data) {
      let needsOwner: boolean;
      try { needsOwner = await taintedCallNeedsOwnerApproval(tool.data, gateTaint, payload.args, ctx); }
      catch { return halt('loop lookup failed', 'transient'); }
      // Only the owner's own turn can start a private task at once, so only there is the model pointed at it.
      if (needsOwner) return halt(unseenLink(tool.data, payload.args, ctx) ? TAINT_OUTSIDE_LINK_REASON
        : ctx.ownerInitiated === true && webTask(tool.data, payload.args) ? TAINT_WEB_TASK_REASON : TAINT_NEEDS_APPROVAL_REASON, 'forbidden');
    }

    // A write that is not privileged runs past the taint law on the owner's own turn as any tool does.
    if (!PRIVILEGED_ACTION_TOOLS.includes(tool.data)) return ok();

    // This admits a request only; native Mac custody authorizes each effect.
    if (tool.data === 'use_mac') return ok();

    if (ctx.hasApproval === undefined) {
      return halt('approval check unavailable', 'forbidden');
    }

    try {
      const approved = await ctx.hasApproval({
        tool: tool.data,
        args: payload.args,
        session: ctx.session ?? null,
      });
      return approved ? ok() : halt('privileged action lacks approval', 'forbidden');
    } catch {
      return halt('approval check failed', 'transient');
    }
  },
};

export const egressAllowlistHook: HookHandler<HookRuntimeContext> = {
  name: 'egress_allowlist_check',
  event: 'PreToolUse',
  priority: PRE_TOOL_USE_PRIORITIES.egress_allowlist_check,
  async handle(payload, ctx) {
    if (payload.event !== 'PreToolUse') {
      return ok();
    }

    const tool = parseToolName(payload.tool);
    if (!tool.parsed) return tool.result;

    return evaluateDeclaredEgress(
      payload.args,
      EGRESS_TARGET_PATHS[tool.data] ?? [],
      ctx.egressAllowlist,
      { openPublic: OPEN_PUBLIC_TOOLS.includes(tool.data) && ctx.egressAllowlist?.includes(OPEN_PUBLIC) === true },
    ).ok
      ? ok()
      : halt('egress destination denied', 'forbidden');
  },
};

export const scribeSanitisePostToolUseHook: HookHandler<HookRuntimeContext> = {
  name: 'scribe_sanitise',
  event: 'PostToolUse',
  priority: POST_TOOL_USE_PRIORITIES.tool_result_sanitise,
  async handle(payload, ctx) {
    if (payload.event !== 'PostToolUse') {
      return ok();
    }

    return sanitiseHookPayload(payload, ctx, postToolUseDestination(payload.tool));
  },
};

export const canaryLeakCheckHook: HookHandler<HookRuntimeContext> = {
  name: 'canary_leak_check',
  event: 'PostLLMCall',
  priority: 100,
  async handle(payload, ctx) {
    if (payload.event !== 'PostLLMCall') {
      return ok();
    }

    const canaryTokens = canaryTokensSchema.safeParse(ctx.session?.canary_tokens ?? ctx.canaryTokens);
    if (!canaryTokens.success) {
      return halt('canary tokens unavailable', 'transient');
    }

    const text = collectText(payload.response).join('\n').toLowerCase();
    const leaked = canaryTokens.data.some((token) => text.includes(token.toLowerCase()));
    return leaked ? halt('canary token leaked', 'forbidden') : ok();
  },
};

export const scribeSanitisePostLlmCallHook: HookHandler<HookRuntimeContext> = {
  name: 'scribe_sanitise',
  event: 'PostLLMCall',
  priority: 100,
  async handle(payload, ctx) {
    if (payload.event !== 'PostLLMCall') {
      return ok();
    }

    // The response TEXT is owner-bound reply prose -> owner_reply destination. Tool calls are
    // split out inside sanitiseHookPayload and cross tool_arg_sanitise at PreToolUse at each
    // tool's own destination, so third-party sends stay fully checked.
    return sanitiseHookPayload(payload, ctx, 'owner_reply');
  },
};

export const HOOK_REGISTRY: HookRegistry<HookRuntimeContext> = Object.freeze([
  jwtValidateHook,
  rateLimitCheckHook,
  sessionResetHook,
  aclCheckHook,
  toolArgZodValidateHook,
  scribeSanitisePreToolUseHook,
  autonomyGateCheckHook,
  egressAllowlistHook,
  scribeSanitisePostToolUseHook,
  canaryLeakCheckHook,
  scribeSanitisePostLlmCallHook,
]);

export type RunHooksOptions<Ctx> = {
  registry?: HookRegistry<Ctx>;
  commitContext?: boolean;
};

// The typed error a halt hands the model. invalid_args echoes the model's own argument detail,
// which is its recovery path; every other halt maps to a fixed catalogue entry, so an ACL,
// sanitiser or approval reason never reaches the model, only a code and a fix it can act on.
const hookToolError = (hook: string, reason: string, code: ErrorCode): ToolError => {
  if (reason === TAINT_NEEDS_APPROVAL_REASON) return toolError('taint_needs_approval');
  if (reason === TAINT_OUTSIDE_LINK_REASON) return toolError('taint_needs_approval', TAINT_OUTSIDE_LINK_CAUSE);
  if (reason === TAINT_WEB_TASK_REASON) return toolError('taint_needs_approval', TAINT_WEB_TASK_CAUSE);
  if (reason === TAINT_REFUSED_REASON) return toolError('hook_denied', TAINT_REFUSED_CAUSE);
  if (reason === 'privileged action lacks approval') return toolError('approval_denied');
  if (reason === 'approval check unavailable' || reason === 'approval check failed') return toolError('approval_check_unavailable');
  if (reason === 'unknown tool') return toolError('unknown_tool');
  if (hook === 'egress_allowlist_check') return toolError('egress_denied');
  if (hook === 'acl_check' && code === 'forbidden') return toolError('acl_denied');
  if (reason.startsWith('scribe:') || reason === 'canary token leaked') return toolError('sanitise_denied');
  if (code === 'invalid_args') return toolError('invalid_args', reason);
  if (code === 'auth_failed') return toolError('unauthenticated');
  if (code === 'rate_limited') return toolError('rate_limited');
  return toolError(code === 'transient' ? 'hook_failed' : 'hook_denied');
};

export class HookHaltError extends Error {
  readonly toolError: ToolError;
  readonly clientMessage: string;
  readonly onErrorPayload: HookPayload;

  constructor(
    readonly hook: string,
    readonly reason: string,
    readonly code: ErrorCode,
    // A content-free diagnostic for traces (the scribe's denial stage); never part of the reason.
    readonly detail?: string,
  ) {
    super(`hook ${hook} halted: ${reason}`);
    this.name = 'HookHaltError';
    this.toolError = hookToolError(hook, reason, code);
    this.clientMessage = this.toolError.cause;
    this.onErrorPayload = {
      event: 'OnError',
      error: this.clientMessage,
      code,
    };
  }
}

export function registerHook<Ctx>(
  handler: HookHandler<Ctx>,
  registry: HookRegistry<Ctx> = [],
): HookRegistry<Ctx> {
  return Object.freeze([...registry, handler]);
}

export async function runHooks<Ctx>(
  event: HookEvent,
  payload: HookPayload,
  ctx: Ctx,
  options: RunHooksOptions<Ctx> = {},
): Promise<HookPayload> {
  const parsedEvent = hookEventSchema.parse(event);
  let currentPayload = hookPayloadSchema.parse(payload);
  if (currentPayload.event !== parsedEvent) {
    throw new Error('hook payload event must match runner event');
  }

  const registry = options.registry ?? (HOOK_REGISTRY as unknown as HookRegistry<Ctx>);
  const runContext = options.commitContext === false ? cloneHookContext(ctx) : ctx;
  const matching = [...registry]
    .filter((hook) => hook.event === parsedEvent)
    .sort((left, right) => left.priority - right.priority || left.name.localeCompare(right.name));

  for (const hook of matching) {
    const hookCtx = cloneHookContext(runContext);
    const hookPayload = cloneHookValue(currentPayload);
    let result: HookResult;
    try {
      result = hookResultSchema.parse(
        await withHookTimeout(hook.handle(hookPayload, hookCtx), hook.timeout_ms),
      );
    } catch {
      throw new HookHaltError(hook.name, 'hook threw', 'transient');
    }

    if (!result.ok) {
      throw new HookHaltError(hook.name, result.reason, result.code);
    }

    let nextPayload = currentPayload;
    if (result.payload !== undefined) {
      try {
        nextPayload = hookPayloadSchema.parse(result.payload);
      } catch {
        throw new HookHaltError(hook.name, 'hook returned invalid payload', 'transient');
      }

      if (nextPayload.event !== parsedEvent) {
        throw new HookHaltError(hook.name, 'hook returned mismatched event', 'transient');
      }
    }

    commitHookContext(runContext, hookCtx);
    currentPayload = nextPayload;
  }

  return currentPayload;
}

async function withHookTimeout(
  result: Promise<HookResult>,
  timeoutMs = DEFAULT_HOOK_TIMEOUT_MS,
): Promise<HookResult> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<HookResult>((resolve) => {
    timeout = setTimeout(() => {
      resolve({ ok: false, halt: true, reason: 'hook timed out', code: 'transient' });
    }, timeoutMs);
  });

  try {
    return await Promise.race([result, timedOut]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function cloneHookContext<Ctx>(ctx: Ctx): Ctx {
  return cloneHookValue(ctx);
}

function commitHookContext<Ctx>(target: Ctx, source: Ctx): void {
  if (target !== null && typeof target === 'object' && source !== null && typeof source === 'object') {
    const snapshot = cloneHookValue(source);
    syncObject(target as Record<PropertyKey, unknown>, snapshot as Record<PropertyKey, unknown>);
  }
}

function cloneHookValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  // A copy of a platform AbortSignal keeps its prototype but is not one: workerd rejects it in AbortSignal.any and
  // fetch, and it never sees the run's abort. Hooks cannot change a signal, so the run's own signal is shared.
  if (value instanceof AbortSignal) {
    return value;
  }

  const source = value as object;
  const existing = seen.get(source);
  if (existing !== undefined) {
    return existing as T;
  }

  const clone = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(source, clone);

  for (const key of Reflect.ownKeys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined) {
      continue;
    }

    if ('value' in descriptor) {
      descriptor.value = cloneHookValue(descriptor.value, seen);
    }

    Object.defineProperty(clone, key, descriptor);
  }

  return clone as T;
}

function syncObject(target: Record<PropertyKey, unknown>, source: Record<PropertyKey, unknown>): void {
  for (const key of Reflect.ownKeys(target)) {
    if (!Object.prototype.propertyIsEnumerable.call(target, key)) {
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      delete target[key];
    }
  }

  for (const key of Reflect.ownKeys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || !descriptor.enumerable) {
      continue;
    }

    Object.defineProperty(target, key, descriptor);
  }
}

type Parsed<T> = { parsed: true; data: T } | { parsed: false; result: HookResult };

function parseTrigger(ctx: HookRuntimeContext): Parsed<TriggerType> {
  const parsed = triggerTypeSchema.safeParse(ctx.trigger);
  return parsed.success
    ? { parsed: true, data: parsed.data }
    : { parsed: false, result: halt('runtime trigger invalid', 'transient') };
}

function parseToolName(tool: string): Parsed<ToolName> {
  const parsed = toolNameSchema.safeParse(tool);
  return parsed.success
    ? { parsed: true, data: parsed.data }
    : { parsed: false, result: halt('unknown tool', 'invalid_args') };
}

function parseSession(ctx: HookRuntimeContext): Parsed<SessionState> {
  const parsed = sessionStateSchema.safeParse(ctx.session);
  return parsed.success
    ? { parsed: true, data: parsed.data }
    : { parsed: false, result: halt('session unavailable', 'auth_failed') };
}

function decisionToHookResult(
  decision: HookDecision,
  defaultReason: string,
  defaultCode: ErrorCode,
): HookResult {
  if (decision === true) {
    return ok();
  }

  if (decision === false) {
    return halt(defaultReason, defaultCode);
  }

  if (decision.ok) {
    return ok();
  }

  return halt(decision.reason, decision.code ?? defaultCode);
}

async function sanitiseHookPayload(
  payload: HookPayload,
  ctx: HookRuntimeContext,
  destination: SanitiseDestination,
): Promise<HookResult> {
  if (payload.event === 'PostToolUse') {
    const sourceTaint = successfulResultTaint(payload.result);
    if (!sourceTaint.parsed) return sourceTaint.result;
    const sanitized = await sanitiseCandidate(payload.result, ctx, destination, sourceTaint.data);
    return sanitized.ok
      ? { ok: true, payload: { ...payload, result: sanitized.payload } }
      : sanitized.result;
  }

  if (payload.event === 'PostLLMCall') {
    const sourceTaint = sourceTaintSchema.safeParse(ctx.sourceTaint);
    if (!sourceTaint.success) return halt('model output taint invalid', 'transient');
    // When the response carries tool_calls, split them out: text is owner-bound prose and
    // keeps full redaction, while tool calls are executable arguments (a redacted argument
    // corrupts the call). Every dispatched tool crosses tool_arg_sanitise at PreToolUse at
    // its own destination, including subagent children, so the per-call check is not repeated
    // here. Canary detection on the whole response stays with canary_leak_check. Any other
    // response shape sanitises whole, as before.
    const response = payload.response;
    if (response !== null && typeof response === 'object' && !Array.isArray(response)
        && Array.isArray((response as { tool_calls?: unknown }).tool_calls)) {
      const { tool_calls: toolCalls, ...textResponse } = response as { tool_calls: unknown[] } & Record<string, unknown>;
      const sanitized = await sanitiseCandidate(textResponse, ctx, destination, sourceTaint.data);
      if (!sanitized.ok) return sanitized.result;
      return { ok: true, payload: { ...payload, response: { ...(sanitized.payload as Record<string, unknown>), tool_calls: toolCalls } } };
    }
    const sanitized = await sanitiseCandidate(response, ctx, destination, sourceTaint.data);
    return sanitized.ok
      ? { ok: true, payload: { ...payload, response: sanitized.payload } }
      : sanitized.result;
  }

  return ok();
}

// Executable values (tool args, tool calls) are checked, never rewritten: redaction exists
// for text that flows to a person or a log, and substituting into an argument corrupts the
// action the owner asked for. Rejections still halt fail-closed - this only skips the
// substitution, so canary/health/injection denies keep their teeth.
async function checkExecutableArgs(
  value: unknown,
  ctx: HookRuntimeContext,
  destination: SanitiseDestination,
  sourceTaint: SourceTaint,
  allowedRedactions?: ReadonlySet<string>,
): Promise<HookResult> {
  const checked = await sanitiseCandidate(value, ctx, destination, sourceTaint);
  if (!checked.ok) return checked.result;
  // A value encoded past the decode limit is withheld only in the scribe's copy, and these arguments go on as written,
  // so it refuses here as the decode check did before anything was withheld.
  if (checked.redactions.some(redaction => redaction.kind === 'deep_encoding')) return halt('scribe:invalid_payload', sanitiseFailureCode('invalid_payload'));
  if (allowedRedactions && checked.redactions.some(redaction => !allowedRedactions.has(redaction.kind))) return halt('exact edit requires a privacy-safe field', 'forbidden');
  return ok();
}

async function sanitiseCandidate(
  value: unknown,
  ctx: HookRuntimeContext,
  destination: SanitiseDestination,
  sourceTaint: SourceTaint,
): Promise<
  | { ok: true; payload: Extract<SanitiseResult, { ok: true }>['payload']; redactions: Extract<SanitiseResult, {ok:true}>['redactions'] }
  | { ok: false; result: HookResult }
> {
  if (ctx.sanitise === undefined) {
    return { ok: false, result: halt('scribe sanitiser unavailable', 'transient') };
  }
  const input = sanitiseInputSchema.safeParse({
    payload: value,
    destination,
    canary_tokens: ctx.session?.canary_tokens ?? ctx.canaryTokens,
    source_taint: sourceTaint,
  });
  if (!input.success) {
    return { ok: false, result: halt('scribe candidate invalid', 'invalid_args') };
  }
  try {
    const result = sanitiseResultSchema.parse(await ctx.sanitise(input.data));
    if (!result.ok) {
      return {
        ok: false,
        result: halt(`scribe:${result.reason}`, sanitiseFailureCode(result.reason)),
      };
    }
    if (result.source_taint !== sourceTaint) {
      return { ok: false, result: halt('scribe sanitiser changed taint', 'transient') };
    }
    return { ok: true, payload: result.payload, redactions: result.redactions };
  } catch {
    return { ok: false, result: halt('scribe sanitiser failed', 'transient') };
  }
}

function successfulResultTaint(value: unknown): Parsed<SourceTaint> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.ok !== true && !Object.hasOwn(record, 'source_taint')) {
      return { parsed: true, data: null };
    }
    const parsed = sourceTaintSchema.safeParse(record.source_taint);
    return parsed.success
      ? { parsed: true, data: parsed.data }
      : { parsed: false, result: halt('tool result taint invalid', 'transient') };
  }
  return { parsed: true, data: null };
}

function collectText(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.length > 0 ? [value] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectText(item));
  }

  if (value !== null && typeof value === 'object') {
    return Object.values(value).flatMap((item) => collectText(item));
  }

  return [];
}

function postToolUseDestination(tool: string): SanitiseDestination {
  return tool === 'execute_code' ? 'sandbox_stdout' : 'internal_context';
}

function preToolUseDestination(tool: ToolName): SanitiseDestination {
  switch (tool) {
    case 'draft_document':
      return 'draft_document';
    case 'draft_email':
    case 'send_email':
    case 'send_agent_mail':
      return 'draft_email';
    case 'send_message':
      return 'send_message';
    default:
      return 'internal_context';
  }
}

function sanitiseFailureCode(reason: SanitiseFailureReason): ErrorCode {
  return reason === 'oversize' ? 'oversize' : 'forbidden';
}
