import { z } from 'zod';
import type { TriggerType } from '../core/trigger';

// Canonical tool-name union — single owner of the tool surface. Never assert a tool count
// in prose; derive it from this union (ADR-0021 amendment). Order is contract: reads 1-16,
// copilot writes + reclassified search_connector + deferred execute_code 17-24 (ADR-0021),
// threading 25-29 (ADR-0039), search_tools 30 (ADR-0034 first-class lazy discovery),
// reminders 31-33 (owner queue slice 2), propose_calendar_change 34 (slice 3),
// open loops and proactivity 35-37 (W6), tool-output offload read 38 (TE3).
// browse_page 40 (B-tool-1 read-only browser slice). browse_act 41 (B-tool-2 bounded actions).
// 'query_calendar' is the ratified name (ADR-0040) — 'get_schedule' is drift.
// 'execute_code' stays typed while dispatchable nowhere (ADR-0050): eligibility is a
// TOOL_PERMISSIONS change, never a breaking type change.
export const toolNameSchema = z.enum([
  'get_crs',
  'get_health',
  'query_calendar',
  'get_communication',
  'search_communication',
  'read_thread',
  'get_tasks',
  'get_master_metrics',
  'get_context',
  'query_availability',
  'read_memory',
  'remember',
  'forget_memory',
  'search_episodes',
  'propose_action',
  'execute_action',
  'send_message',
  'web_search',
  'read_document',
  'list_artifacts',
  'read_artifact',
  'call_mcp_tool',
  'read_mcp_tool',
  'search_mcp_tools',
  'read_drive',
  'write_task',
  'update_task',
  'draft_document',
  'create_artifact',
  'revise_artifact',
  // restore_artifact: bring back a kept earlier revision as a new one, so a revise can be undone.
  'restore_artifact',
  'export_artifact',
  'draft_email',
  'send_email',
  'search_connector',
  'propose_schedule',
  'write_sheet_cell',
  'execute_code',
  'create_thread',
  'delete_message',
  'restore_message',
  'archive_thread',
  'update_thread_topics',
  'search_tools',
  'set_reminder',
  'list_reminders',
  'cancel_reminder',
  'propose_calendar_change',
  'propose_google_task_change',
  'open_loop',
  'close_loop',
  'raise_approval',
  'approve_shown',
  'track_responsibility',
  'update_todo',
  'list_responsibilities',
  'close_responsibility',
  'set_proactivity',
  'set_schedule_preference',
  'read_tool_output',
  'connect_service',
  // send_console_link: the host sends the owner a one-time console sign-in link on the turn's own surface.
  'send_console_link',
  'browse_page',
  'browse_act',
  // delegate_task 42 (subagent orchestration v1): turn-scoped, owner chat turns only; children
  // get a narrowed read-only tool set and cannot delegate further (flat, depth 1).
  'delegate_task',
  // log_meal/log_workout/list_health_logs 43-45 (A9): owner-confirmed chat turns write; the
  // proactive beats read recent entries through the ledger, not the tool ACL (reminder pattern).
  'log_meal',
  'log_workout',
  'list_health_logs',
  // delete_health_log: remove one meal or workout log by id, the undo for log_meal and log_workout.
  'delete_health_log',
  'set_sleep_need',
  // track/log/list/stop_medication: the owner's medicines, on the health plane; owner turns only, offered while MEDICATIONS is on.
  'track_medication',
  'log_medication',
  'list_medications',
  'stop_medication',
  // set/list/cancel_standing_order 47-49 (A7): typed standing orders, owner-confirmed turns
  // only; every-turn injection is read-only context, scheduled runs fire machine turns.
  'set_standing_order',
  'list_standing_orders',
  'cancel_standing_order',
  // The owner's standing grants: ask for one (a card the owner approves), end one, or pause them all. Owner turns only.
  'propose_standing_grant',
  'revoke_standing_grant',
  'pause_autonomy',
  // workspace 50-52 (files slice): owner-private file store, owner-initiated (user_message) only; list/read stamped external.
  'workspace_list',
  'workspace_read',
  'workspace_search',
  'workspace_write',
  'workspace_render',
  // extract_archive: unpack a workspace zip into a folder beside it (WALDO_FILE_TOOLS).
  'extract_archive',
  'skills_list',
  'skills_install',
  'skills_disable',
  'skills_load',
  'use_mac',
  // search_contacts: the owner's Google contacts and other contacts, by name or address prefix.
  'search_contacts',
  // send_progress_note: a short non-blocking note to the owner's chat while their own turn keeps working.
  'send_progress_note',
  // owner_message_heard: what the running owner turn does with a newer owner message that arrived while it ran: fold it into
  // this answer, queue it as its own turn, or stop this turn for it.
  'owner_message_heard',
  // attach_file: queue one of the owner's workspace files to go out with this turn's reply, where the surface carries files.
  'attach_file',
  // start_task/cancel_task: hand long, parallel or untrusted work to a task worker that holds no authority, and stop one.
  'start_task',
  'cancel_task',
  // record_owner_finding/list_owner_findings: the owner look-up skill keeps what it found about the owner on the public web,
  // each finding with its source, unconfirmed until the owner keeps or corrects it. Owner chat turns only.
  'record_owner_finding',
  'list_owner_findings',
  // react_to_message: a standard tapback on the owner's message the turn answers, where the surface's host verified tapbacks.
  'react_to_message',
  // connect_app: the host sends the owner a one-time connect link or device code for one catalogue app, on the turn's own surface.
  'connect_app',
  // send_agent_mail: propose an email Waldo sends as itself from the owner's Waldo address; the owner approves it on a card.
  'send_agent_mail',
  // offer_replies: short answers the owner can tap for the one question a planning card asks; they go out with the card.
  'offer_replies',
  // search_history: the owner's past runs, tasks, scheduled runs and decided cards, hot and archived; owner turns only, read-only.
  'search_history',
  // get_screen_time: the owner's daily screen-time summaries as their phone sent them; offered while SCREEN_TIME is on.
  'get_screen_time',
  // get_device_context: each of the owner's phones' time zone and city as the phone last sent them; offered while DEVICE_PLACE is on.
  'get_device_context',
  // get_weather: today's and tomorrow's weather where the owner's phones last were, from Apple Weather; offered while DEVICE_WEATHER is on.
  'get_weather',
  // propose_calendar_plan: a day plan's new blocks on one card the owner approves in one tap; offered while CALENDAR_PLAN is on.
  'propose_calendar_plan',
  // set_quest: start or change one of the owner's quests (ADR-0064 GoalRecord); the owner's own chat turn only.
  'set_quest',
  // set_experiment and review_experiment: one change tried inside a quest and its zone comparison with the owner's usual
  // (ADR-0064 health-quests amendment); the owner's own chat turn only.
  'set_experiment',
  'review_experiment',
  // check_task: how one background task the model started stands, and its result while the owner has not heard it yet.
  'check_task',
  // query_phone_calendar: the events on the owner's phone calendars as the phone last sent them; offered while DEVICE_CALENDAR is on.
  'query_phone_calendar',
  // steer_task: change a running background task's work, as a correction or an addition, keeping its id (WALDO_TASK_STEER).
  'steer_task',
  // show_chart: a chart in the owner's app reply (the app.v1 chart_series part), with words for a build that draws none.
  'show_chart',
  // show_health_chart: a chart of the owner's own readings in their app reply; the reply keeps the query, never the values,
  // and the app's read draws it live. Offered while HEALTH_CHARTS is on.
  'show_health_chart',
  // read_import/import_memories: the owner's own messages in a ChatGPT or Claude export they uploaded, and what Waldo keeps
  // from them as its read, quoted from the owner's words, until the owner confirms it. Owner chat turns only.
  'read_import',
  'import_memories',
  // end_run: how a run Waldo started ends, chosen by the model: send, ask the owner, nothing to send, or a follow-up set for later.
  'end_run',
  // read_notes/rewrite_notes: Waldo's own page of what it is watching, concluded and expects next; every general wake reads it
  // first and rewrites it last, and the owner reads and corrects it in chat.
  'read_notes',
  'rewrite_notes',
  // read_memory_file/rewrite_memory_file: Waldo's four memory files (profile, health in words, constellation, notes), every
  // write a revision; owner lines are kept and only the owner's own turn adds one.
  'read_memory_file',
  'rewrite_memory_file',
  // write_home_card: the general wake writes the one card the owner sees first on Home (app.v1 home-card).
  'write_home_card',
  // Deep reads over the owner's inbox and health plane: everything new since a cursor, one person joined across contacts,
  // mail and calendar, one local day of the phone's places and events, and the owner's own per-signal baselines.
  'whats_new_since',
  'person_view',
  'device_day',
  'get_health_baselines',
  // query_health: aggregates over the owner's whole health history, turn-only.
  'query_health',
  // set_health_baseline: one health department's standing baseline in words, Waldo's read.
  'set_health_baseline',
  // request_phone_sync: ask the owner's phone to send what it holds now (socket when the app is open, else a silent push).
  'request_phone_sync',
  // read_mail_attachment: one file attached to a mail, read as text in pages (a PDF, an office file, an image described).
  'read_mail_attachment',
  // weigh_mail: Waldo's estimate, in minutes, of the work one mail asks of the owner; Weight sums these per day.
  'weigh_mail',
]);
export type ToolName = z.infer<typeof toolNameSchema>;

// The per-trigger ACL is the security boundary (ADR-0008): scoping cuts prompt cost and
// injection blast radius — a trigger without a permission gives injection nowhere to go.
// The deny-first check runs at PreToolUse priority 100 (ADR-0032) and is rebuilt from this
// map at every DO wake; no prior-session authorisation carries forward (ADR-0033).
// skills_load is on every trigger but the tool-less planner: it selects reviewed instructions and grants no tool, so the
// model can choose a procedure in any turn without that turn's reach growing.
export const TOOL_PERMISSIONS: Readonly<Record<TriggerType, readonly ToolName[]>> = {
  brief: [
    'get_crs',
    'get_health',
    'get_screen_time',
    'get_device_context',
    'get_weather',
    'query_calendar',
    'query_phone_calendar',
    'connect_service',
    'get_communication',
    'search_communication',
    'read_thread',
    'read_mail_attachment',
    'get_tasks',
    'get_master_metrics',
    'get_context',
    'query_availability',
    'read_memory',
    'search_episodes',
    'search_connector',
    'propose_action',
    'send_message',
    'skills_load',
  ],
  fetch_alert: ['get_crs', 'get_health', 'get_screen_time', 'get_device_context', 'get_weather', 'read_memory', 'propose_action', 'send_message', 'skills_load'],
  patrol: ['get_crs', 'get_health', 'get_screen_time', 'get_device_context', 'get_weather', 'read_memory', 'search_connector', 'propose_action', 'skills_load'],
  pre_brief_sweep: [
    'get_crs',
    'get_health',
    'get_screen_time',
    'query_calendar',
    'connect_service',
    'get_communication',
    'search_communication',
    'read_thread',
    'read_mail_attachment',
    'get_tasks',
    'get_master_metrics',
    'get_context',
    'query_availability',
    'read_memory',
    'search_episodes',
    'search_connector',
    'skills_load',
  ],
  handoff_explore: [
    'get_crs',
    'get_health',
    'get_screen_time',
    'query_calendar',
    'query_phone_calendar',
    'connect_service',
    'get_communication',
    'search_communication',
    'read_thread',
    'read_mail_attachment',
    'get_tasks',
    'get_master_metrics',
    'get_context',
    'query_availability',
    'read_memory',
    'search_episodes',
    'search_connector',
    'web_search',
    'browse_page',
    'read_document',
    'list_artifacts',
    'read_artifact',
    'search_tools',
    'skills_load',
  ],
  handoff_plan: ['get_crs', 'get_health', 'get_screen_time', 'get_device_context', 'get_weather', 'query_calendar', 'query_phone_calendar', 'connect_service', 'get_tasks', 'propose_action', 'skills_load'],
  // The mutation cluster: execute_action + writes + send_message, reachable only after
  // explicit user approval through propose_action (ADR-0008).
  handoff_act: [
    'execute_action',
    'write_task',
    'update_task',
    'draft_document',
    'create_artifact',
    'revise_artifact',
    'draft_email',
    'propose_schedule',
    'write_sheet_cell',
    'send_message',
    'skills_load',
  ],
  handoff_replan: [
    'get_crs',
    'get_health',
    'get_screen_time',
    'query_calendar',
    'connect_service',
    'get_tasks',
    'update_task',
    'propose_action',
    'skills_load',
  ],
  intervention: ['get_crs', 'get_health', 'get_screen_time', 'get_device_context', 'get_weather', 'query_phone_calendar', 'read_memory', 'update_task', 'propose_action', 'skills_load'],
  // Everything except execute_code (ADR-0050) — no trigger ever gets the full surface.
  user_message: [
    'use_mac',
    'get_crs',
    'get_health',
    'get_screen_time',
    'get_device_context',
    'get_weather',
    'query_calendar',
    'query_phone_calendar',
    'connect_service',
    'send_console_link',
    'connect_app',
    'send_progress_note',
    'owner_message_heard',
    'attach_file',
    'react_to_message',
    'get_communication',
    'search_communication',
    'search_contacts',
    'read_thread',
    'read_mail_attachment',
    'get_tasks',
    'get_master_metrics',
    'get_context',
    'query_availability',
    'read_memory',
    'remember',
    'forget_memory',
    'search_episodes',
    'search_connector',
    'web_search',
    'browse_page',
    'browse_act',
    'delegate_task',
    'read_document',
    'list_artifacts',
    'read_artifact',
    'call_mcp_tool',
    'read_mcp_tool',
    'search_mcp_tools',
    'read_drive',
    'write_task',
    'update_task',
    'draft_document',
    'create_artifact',
    'revise_artifact',
    'restore_artifact',
    'export_artifact',
    'draft_email',
    'send_email',
    'send_agent_mail',
    'offer_replies',
    'end_run',
    'read_notes',
    'rewrite_notes',
    'rewrite_memory_file',
    'write_home_card',
    'whats_new_since',
    'weigh_mail',
    'person_view',
    'device_day',
    'get_health_baselines',
    'query_health',
    'set_health_baseline',
    'request_phone_sync',
    'show_chart',
    'show_health_chart',
    'propose_schedule',
    'write_sheet_cell',
    'propose_action',
    'execute_action',
    'send_message',
    'create_thread',
    'delete_message',
    'restore_message',
    'archive_thread',
    'update_thread_topics',
    'search_tools',
    'set_reminder',
    'list_reminders',
    'cancel_reminder',
    'propose_calendar_change',
    'propose_calendar_plan',
    'propose_google_task_change',
    'open_loop',
    'close_loop',
    'raise_approval',
    'approve_shown',
    'track_responsibility',
    'set_proactivity',
    'set_schedule_preference',
    'set_quest',
    'set_experiment',
    'review_experiment',
    'read_tool_output',
    'log_meal',
    'log_workout',
    'list_health_logs',
    'delete_health_log',
    'set_sleep_need',
    'track_medication',
    'log_medication',
    'list_medications',
    'stop_medication',
    'set_standing_order',
    'list_standing_orders',
    'cancel_standing_order',
    'propose_standing_grant',
    'revoke_standing_grant',
    'pause_autonomy',
    'workspace_list',
    'workspace_read',
    'workspace_search',
    'workspace_write',
    'workspace_render',
    'extract_archive',
    'skills_list',
    'skills_install',
    'skills_disable',
    'skills_load',
    'start_task',
    'cancel_task',
    'check_task',
    'steer_task',
    'record_owner_finding',
    'list_owner_findings',
    'read_import',
    'import_memories',
    'search_history',
  ],
  dreaming_mode: ['read_memory', 'search_episodes', 'skills_load'],
  // Always carries send_message — a Spot is never silent (ADR-0042).
  pre_activity_spot: [
    'get_crs',
    'query_calendar',
    'connect_service',
    'read_memory',
    'propose_schedule',
    'propose_action',
    'send_message',
    'skills_load',
  ],
  // Outcome-bound candidate planning has no inherited capabilities. Provider text can propose
  // steps, but cannot discover or invoke any tool through this trigger.
  work_unit_plan: [],
};

// ADR-0034 lazy discovery: on the verbose triggers the prompt builder loads only the
// always-on set and the model discovers the rest via search_tools; narrow ACLs stay
// full-load — discovery overhead beats the benefit below ~10 tools.
export const LAZY_DISCOVERY_TRIGGERS: readonly TriggerType[] = ['user_message', 'handoff_explore'];

// Loaded even in lazy mode (ADR-0034). The ACL stays authoritative deny-first (ADR-0008):
// handoff_explore grants neither send_message nor propose_action, so the loadable set
// there is this list ∩ the ACL — loading never widens permission.
// connect_service joined the always-on set (owner direction 2026-09-24): connect intent must be
// prompt-visible without discovery - the model cannot search_tools for a tool it does not know exists.
// send_console_link joined for the same reason: the owner asks for their console in words, never a slash command. So did
// connect_app: an owner asks in chat to connect an app, and the model cannot search for a tool it does not know exists.
export const ALWAYS_ON_TOOLS: readonly ToolName[] = [
  'read_memory',
  'remember',
  'forget_memory',
  'send_message',
  'propose_action',
  'search_tools',
  'connect_service',
  'send_console_link',
  'connect_app',
  'skills_list',
  'use_mac',
];

// search_tools returns top-K by query relevance only — "show me everything" is
// unrepresentable, which is what keeps lazy loading lazy (ADR-0034). Read-only, not
// autonomy-gated; its trigger allowlist is exactly LAZY_DISCOVERY_TRIGGERS.
export const searchToolsArgsSchema = z.strictObject({
  query: z.string().min(1).max(200),
  limit: z.int().min(1).max(5).default(3),
});
export type SearchToolsArgs = z.infer<typeof searchToolsArgsSchema>;
