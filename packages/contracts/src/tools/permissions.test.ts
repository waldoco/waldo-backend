// Owning ADRs: ADR-0008 (per-trigger ACL is the security boundary), ADR-0021 + amendment
// (canonical tool surface = the union, never a prose count), ADR-0039 (threading tools),
// ADR-0040 (query_calendar rename), ADR-0050 (execute_code in zero ACLs), ADR-0034
// (search_tools first-class + lazy discovery).
//
// Rejected framing (recorded, not encoded) — Option B: a bare 29-member union with
// search_tools deferred or implemented outside the canonical union. Option A ships per
// ADR-0034: search_tools is union member 30, granted in exactly user_message +
// handoff_explore, with the always-on set read_memory/send_message/propose_action/
// search_tools.
//
// Invariants under test: exact union membership + order; exact per-trigger ACL arrays;
// execute_code dispatchable nowhere; call_mcp_tool gated to user_message; no trigger gets
// the full surface; pre_activity_spot always carries send_message (ADR-0042); search_tools
// args bounds + default. Failure modes caught: a tool leaking into a forbidden trigger's
// ACL, a retired tool name resurfacing, blast-radius widening of brief, lazy discovery
// drifting beyond the two verbose triggers, a pre-brief sweep gaining a write/send
// capability, an unbounded search_tools query or limit.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LLM_TOOLS_MAX } from '../adapters/llm';
import { triggerTypeSchema } from '../core/trigger';
import {
  ALWAYS_ON_TOOLS,
  LAZY_DISCOVERY_TRIGGERS,
  searchToolsArgsSchema,
  TOOL_PERMISSIONS,
  toolNameSchema,
} from './permissions';

const triggersGranting = (tool: string): readonly string[] =>
  triggerTypeSchema.options.filter((trigger) =>
    (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(tool),
  );

describe('toolName', () => {
  it('matches the canonical closed tool registry in order', () => {
    expect(toolNameSchema.options).toEqual([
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
      'send_console_link',
      'browse_page',
      'browse_act',
      'delegate_task',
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
      'use_mac',
      'search_contacts',
      'send_progress_note',
      'owner_message_heard',
      'attach_file',
      'start_task',
      'cancel_task',
      'record_owner_finding',
      'list_owner_findings',
      'react_to_message',
      'connect_app',
      'send_agent_mail',
      'offer_replies',
      'search_history',
      'get_screen_time',
      'get_device_context',
      'get_weather',
      'propose_calendar_plan',
      'set_quest',
      'set_experiment',
      'review_experiment',
      'check_task',
      'query_phone_calendar',
      'steer_task',
      'show_chart',
      'show_health_chart',
      'read_import',
      'import_memories',
      'end_run',
      'read_notes',
      'rewrite_notes',
      'read_memory_file',
      'rewrite_memory_file',
      'write_home_card',
      'whats_new_since',
      'person_view',
      'device_day',
      'get_health_baselines',
      'query_health',
      'set_health_baseline',
      'request_phone_sync',
      'read_mail_attachment',
      'weigh_mail',
    ]);
  });

  it("rejects the retired 'get_schedule' — renamed query_calendar (ADR-0040)", () => {
    expect(toolNameSchema.safeParse('get_schedule').success).toBe(false);
  });

  it("rejects a skill name — compositions are skills, not tools (ADR-0021)", () => {
    expect(toolNameSchema.safeParse('summarise_meeting').success).toBe(false);
  });
});

describe('TOOL_PERMISSIONS', () => {
  it('covers all 13 triggers and every entry is a canonical tool name', () => {
    expect(Object.keys(TOOL_PERMISSIONS).sort()).toEqual([...triggerTypeSchema.options].sort());
    for (const trigger of triggerTypeSchema.options) {
      expect(z.array(toolNameSchema).safeParse(TOOL_PERMISSIONS[trigger]).success).toBe(true);
    }
  });

  it('every ACL fits the LLM request tools cap - drift here killed every live turn (2026-09-27)', () => {
    // contracts/adapters/llm.ts validates the declared tools array with .max(LLM_TOOLS_MAX).
    // user_message grants the full ratified surface minus execute_code, so the union growing
    // past the cap made EVERY user_message turn fail validation in 0ms. This parity check
    // fails CI instead.
    for (const trigger of triggerTypeSchema.options) {
      expect(TOOL_PERMISSIONS[trigger].length).toBeLessThanOrEqual(LLM_TOOLS_MAX);
    }
  });

  it('grants exactly the ADR-pinned ACL per trigger — any membership or order drift fails', () => {
    expect(TOOL_PERMISSIONS).toEqual({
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
      work_unit_plan: [],
    });
  });

  it('grants no trigger the full surface', () => {
    for (const trigger of triggerTypeSchema.options) {
      expect(TOOL_PERMISSIONS[trigger].length).toBeLessThan(toolNameSchema.options.length);
    }
    // read_memory_file waits for read_notes' slot under the 128-tool request cap; it joins when MEMORY_FILES is removed.
    const withheld = ['execute_code', 'update_todo', 'list_responsibilities', 'close_responsibility', 'read_memory_file'];
    expect(TOOL_PERMISSIONS.user_message).toHaveLength(toolNameSchema.options.length - withheld.length);
    for (const name of withheld) expect(TOOL_PERMISSIONS.user_message).not.toContain(name);
  });

  it("keeps 'execute_code' typed but dispatchable nowhere (ADR-0050)", () => {
    expect(toolNameSchema.options).toContain('execute_code');
    expect(triggersGranting('execute_code')).toEqual([]);
  });

  it("grants 'read_mcp_tool' only in user_message, a read-only allowlisted bridge that is not privileged", () => {
    expect(triggersGranting('read_mcp_tool')).toEqual(['user_message']);
  });

  it("grants 'search_mcp_tools' only in user_message, a read of the owner's connected servers' tool definitions", () => {
    expect(triggersGranting('search_mcp_tools')).toEqual(['user_message']);
  });

  it("grants 'call_mcp_tool' only in user_message — MCP is a gated bridge, not a bypass (ADR-0049)", () => {
    expect(triggersGranting('call_mcp_tool')).toEqual(['user_message']);
  });

  it("grants 'browse_act' in user_message only - bounded actions never run in a handoff", () => {
    expect(triggersGranting('browse_act')).toEqual(['user_message']);
  });

  it("grants 'send_console_link' in user_message only - a job, brief or handoff never mints a console credential", () => {
    expect(triggersGranting('send_console_link')).toEqual(['user_message']);
  });

  it("grants 'connect_app' in user_message only - a job, brief, handoff or inbound mail never sends a connect link", () => {
    expect(triggersGranting('connect_app')).toEqual(['user_message']);
  });

  it("grants 'web_search', 'browse_page' and 'read_document' only in the two verbose triggers", () => {
    for (const tool of ['web_search', 'browse_page', 'read_document']) {
      expect(triggersGranting(tool)).toEqual(['handoff_explore', 'user_message']);
    }
  });

  it('grants the five threading tools in user_message only (ADR-0039)', () => {
    const threading = [
      'create_thread',
      'delete_message',
      'restore_message',
      'archive_thread',
      'update_thread_topics',
    ];
    for (const tool of threading) {
      expect(triggersGranting(tool)).toEqual(['user_message']);
    }
  });

  it("never grants brief 'execute_action' — injection has nowhere to go (ADR-0008)", () => {
    expect(TOOL_PERMISSIONS.brief).not.toContain('execute_action');
  });

  it("always grants pre_activity_spot 'send_message' — a Spot is never silent (ADR-0042)", () => {
    expect(TOOL_PERMISSIONS.pre_activity_spot).toContain('send_message');
  });

  it('keeps pre_brief_sweep read/precompute-only — no send, action, or code execution', () => {
    expect(TOOL_PERMISSIONS.pre_brief_sweep).toContain('get_health');
    expect(TOOL_PERMISSIONS.pre_brief_sweep).not.toContain('send_message');
    expect(TOOL_PERMISSIONS.pre_brief_sweep).not.toContain('execute_action');
    expect(TOOL_PERMISSIONS.pre_brief_sweep).not.toContain('execute_code');
  });

  it('lets every trigger but the tool-less planner load a reviewed skill', () => {
    expect(triggerTypeSchema.options.filter(trigger => !TOOL_PERMISSIONS[trigger].includes('skills_load'))).toEqual(['work_unit_plan']);
  });

  it('keeps the Outcome-bound planning turn on a literal empty ACL', () => {
    expect(TOOL_PERMISSIONS.work_unit_plan).toEqual([]);
  });
});

describe('search_tools — ADR-0034 Option A, first-class', () => {
  it('is granted in exactly the lazy-discovery triggers', () => {
    expect(triggersGranting('search_tools')).toEqual(['handoff_explore', 'user_message']);
    expect([...LAZY_DISCOVERY_TRIGGERS].sort()).toEqual(['handoff_explore', 'user_message']);
  });

  it('limits lazy discovery to the two verbose triggers, in the ADR-pinned order', () => {
    expect(LAZY_DISCOVERY_TRIGGERS).toEqual(['user_message', 'handoff_explore']);
  });

  it('pins the always-on discovery and skill metadata set', () => {
    expect(ALWAYS_ON_TOOLS).toEqual(['read_memory', 'remember', 'forget_memory', 'send_message', 'propose_action', 'search_tools', 'connect_service', 'send_console_link', 'connect_app', 'skills_list', 'use_mac']);
  });

  it('grants connect_service exactly where query_calendar is granted', () => {
    expect(triggersGranting('connect_service')).toEqual(triggersGranting('query_calendar'));
  });

  it('keeps every always-on tool inside the user_message ACL — loading never widens permission', () => {
    for (const tool of ALWAYS_ON_TOOLS) {
      expect(TOOL_PERMISSIONS.user_message).toContain(tool);
    }
  });

  it('keeps the ACL authoritative on handoff_explore: always-on send_message/propose_action are not granted there', () => {
    expect(TOOL_PERMISSIONS.handoff_explore).not.toContain('send_message');
    expect(TOOL_PERMISSIONS.handoff_explore).not.toContain('propose_action');
  });
});

describe('searchToolsArgs', () => {
  const base = { query: 'draft an email to the team', limit: 2 };

  it('accepts a bounded query with an explicit limit', () => {
    expect(searchToolsArgsSchema.safeParse(base).success).toBe(true);
  });

  it('defaults limit to 3 when omitted', () => {
    expect(searchToolsArgsSchema.parse({ query: base.query })).toEqual({
      query: base.query,
      limit: 3,
    });
  });

  it('rejects an empty query (min 1)', () => {
    expect(searchToolsArgsSchema.safeParse({ ...base, query: '' }).success).toBe(false);
  });

  it('rejects a query over 200 chars (max 200)', () => {
    expect(searchToolsArgsSchema.safeParse({ ...base, query: 'q'.repeat(201) }).success).toBe(false);
  });

  it('rejects limit 0 (min 1)', () => {
    expect(searchToolsArgsSchema.safeParse({ ...base, limit: 0 }).success).toBe(false);
  });

  it('rejects limit 6 (max 5)', () => {
    expect(searchToolsArgsSchema.safeParse({ ...base, limit: 6 }).success).toBe(false);
  });

  it('rejects a fractional limit (int only)', () => {
    expect(searchToolsArgsSchema.safeParse({ ...base, limit: 2.5 }).success).toBe(false);
  });

  it('rejects an unknown extra key (strictObject)', () => {
    expect(searchToolsArgsSchema.safeParse({ ...base, offset: 1 }).success).toBe(false);
  });
});
