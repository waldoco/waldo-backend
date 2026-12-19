import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_PERMISSIONS, buildSessionState, type LLMToolCall, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { runToolLoop, type ToolLoopEvent } from '../src/conversation/tool-loop';
import { sanitise } from '../src/scribe/sanitiser';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { FIND_TOOLS, USE_TOOL, harnessToolLoader } from '../src/tools/loader';
import { TOOL_RECORDS, toolsWhere } from '../src/tools/records';
import type { RunToolFacts } from '../src/tools/run-authority';

// A run Waldo starts (a loop run, onboarding's first run) is shown the one catalogue. Every tool that only the owner's own
// turn held before is loaded through find_tools and called through use_tool; the only ones it is refused are those taken
// from the owner's own word, refused by a typed error the model reads. Nothing is hidden.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const WALDO_RUN: RunToolFacts = { ownerTurn: false, chat: false, memoryWrites: true, workspaceOpen: true, longToTask: false };
const MED = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ARGS: Readonly<Record<string, unknown>> = {
  send_progress_note: { text: 'Found two flights so far.' },
  owner_message_heard: { message_id: 'm-2', choice: 'queue' },
  show_health_chart: { title: 'Sleep this week', signal: 'sleep', from: '2030-11-01', to: '2030-11-07', alt_text: 'Sleep each night this week.' },
  show_chart: { title: 'Runs', unit: 'km', alt_text: 'Kilometres run each day.', series: [{ label: 'km', points: [{ t: 1, v: 5 }] }] },
  react_to_message: { reaction: 'like' },
  attach_file: { file_id: 'file-1', revision: 1 },
  connect_app: { connector_id: 'google' },
  raise_approval: { operation: 'list' },
  list_medications: {},
  set_quest: { title: 'Run the Pune half marathon' },
  set_experiment: { quest_id: 'quest:pune', change: 'Lights out by eleven' },
  review_experiment: { id: 'exp:sleep' },
  search_history: { query: 'flights' },
  read_import: { source: 'chatgpt', file_id: 'file-1', revision: 1 },
  import_memories: { source: 'chatgpt', file_id: 'file-1', revision: 1, claims: [{ kind: 'goal', text: 'Training for the Pune half marathon', evidence_quote: 'training for the Pune half marathon', conversation_id: 'gpt-run' }] },
  pause_autonomy: {},
  approve_shown: { approval_id: 'p1' },
  set_sleep_need: { minutes: 480 },
  track_medication: { name: 'Vitamin D', times: ['08:00'] },
  log_medication: { medication_id: MED, status: 'taken' },
  stop_medication: { medication_id: MED },
  propose_standing_grant: { class: 'calendar.move_own_block', window: { from: '09:00', to: '12:00' }, weekdays: [1, 2, 3, 4, 5] },
  revoke_standing_grant: { class: 'calendar.move_own_block' },
};
// The 23 tools only the owner's own turn held when B15 began; search_history has since become an ordinary read for every run.
const FORMERLY_OWNER_TURN_ONLY = ['approve_shown', 'attach_file', 'connect_app', 'import_memories', 'list_medications', 'log_medication', 'owner_message_heard',
  'pause_autonomy', 'propose_standing_grant', 'raise_approval', 'react_to_message', 'read_import', 'review_experiment', 'revoke_standing_grant', 'search_history',
  'send_progress_note', 'set_experiment', 'set_quest', 'set_sleep_need', 'show_chart', 'show_health_chart', 'stop_medication', 'track_medication'] as ToolName[];
const OWNER_WORD = [...toolsWhere((record) => record.ownerWord === true)].sort() as ToolName[];

const ran: string[] = [];
const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));
const handler = (name: ToolName): ToolHandler<unknown, unknown, ToolDispatcherContext> => ({
  name, description: `The ${name} tool.`, schema: z.unknown(), trigger_allowlist: allowlist(name), autonomy_gated: false,
  handle: async () => { ran.push(name); return { ok: true, data: { done: true }, source_taint: null }; },
});
const HANDLERS = [...FORMERLY_OWNER_TURN_ONLY, 'get_tasks' as const].map(handler);
const context = (taint: 'external' | null, flagged = false): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: taint, sanitise, hasApproval: () => false, flaggedMalicious: () => flagged,
  runOrigin: 'waldo', turnId: 'loop-1', runTools: WALDO_RUN, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.parse('2030-11-04T09:00:00Z') }),
} as ToolDispatcherContext);

// Round one loads the tool's definition, round two calls it through use_tool, round three ends the run.
const loopRun = async (tool: ToolName, taint: 'external' | null = null, flagged = false): Promise<Readonly<{ offered: string[]; found: ToolLoopEvent; used: ToolLoopEvent }>> => {
  ran.length = 0;
  const events: ToolLoopEvent[] = [];
  let offered: string[] = [];
  const calls: LLMToolCall[][] = [
    [{ call_id: 'f', name: FIND_TOOLS, arguments: JSON.stringify({ names: [tool] }) }],
    [{ call_id: 'u', name: USE_TOOL, arguments: JSON.stringify({ name: tool, arguments: ARGS[tool] }) }],
  ];
  let round = 0;
  await runToolLoop({ handlers: HANDLERS, ctx: context(taint, flagged), maxSteps: 3, stableMenu: true, loader: harnessToolLoader, onTool: (event) => events.push(event),
    step: async (tools) => { if (round === 0) offered = (tools ?? []).map((t) => t.name); const next = calls[round++]; return next ? { text: '', tool_calls: next } : { text: 'done' }; } });
  return { offered, found: events[0]!, used: events[1]! };
};
const parsed = (event: ToolLoopEvent) => JSON.parse(event.output.split('\n[')[0]!) as Record<string, unknown>;

describe('one catalogue: a run Waldo starts reaches what only the owner\'s turn held', () => {
  it('names the 23 formerly owner-only tools and the 13 taken only from the owner\'s word', () => {
    expect(FORMERLY_OWNER_TURN_ONLY).toHaveLength(23);
    expect(Object.values(TOOL_RECORDS).filter((record) => 'ownerTurnOnly' in record)).toEqual([]);
    expect(OWNER_WORD).toEqual(['approve_shown', 'log_medication', 'propose_standing_grant', 'revoke_standing_grant', 'set_check_ups', 'set_proactivity', 'set_schedule_preference', 'set_sleep_need',
      'set_standing_order', 'skills_disable', 'skills_install', 'stop_medication', 'track_medication']);
    expect(Object.keys(ARGS).sort()).toEqual(FORMERLY_OWNER_TURN_ONLY);
  });

  for (const tool of FORMERLY_OWNER_TURN_ONLY) {
    const ownerWord = OWNER_WORD.includes(tool);
    it(`${tool}: loaded by find_tools and ${ownerWord ? 'refused as needs_owner_word' : 'run'} through use_tool on a loop run`, async () => {
      const { offered, found, used } = await loopRun(tool);
      expect(offered).toEqual(expect.arrayContaining([FIND_TOOLS, USE_TOOL]));
      expect(found.ok, found.output).toBe(true);
      expect(found.output).toContain(`"${tool}"`);
      if (ownerWord) {
        expect(ran).toEqual([]);
        expect(parsed(used)).toMatchObject({ ok: false, error_code: 'needs_owner_word', retryable: false });
      } else {
        expect(ran, used.output).toEqual([tool]);
      }
    });
  }

  it('after a stranger\'s text, a change runs unflagged and is carded once flagged, is still refused where only the owner\'s word will do, and runs where the record exempts it', async () => {
    await loopRun('set_quest', 'external');
    expect(ran).toEqual(['set_quest']);
    const quest = await loopRun('set_quest', 'external', true);
    expect(ran).toEqual([]);
    expect(parsed(quest.used)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(String(parsed(quest.used).error)).toContain('needs the owner\'s approval');
    for (const flagged of [false, true]) {
      const meds = await loopRun('track_medication', 'external', flagged);
      expect(ran).toEqual([]);
      expect(parsed(meds.used)).toMatchObject({ error_code: 'needs_owner_word' });
      await loopRun('import_memories', 'external', flagged);
      expect(ran).toEqual(['import_memories']);
      await loopRun('search_history', 'external', flagged);
      expect(ran).toEqual(['search_history']);
    }
  });
});
