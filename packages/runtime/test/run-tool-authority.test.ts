import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_PERMISSIONS, buildSessionState, toolError, type LLMToolCall, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { runToolLoop, type ToolLoopEvent } from '../src/conversation/tool-loop';
import { sanitise } from '../src/scribe/sanitiser';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { USE_TOOL, harnessToolLoader } from '../src/tools/loader';
import { OWNER_TURN_LONG_TOOLS } from '../src/channels/async-tools';
import { toolsWhere } from '../src/tools/records';
import { STRICTEST_RUN, runToolRefusal, type RunToolFacts } from '../src/tools/run-authority';

// Each row is a tool some runs may not use. Every run is shown the same catalogue, so the call itself is refused for what the
// run is: by a direct call and through use_tool alike, before the tool runs.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
// The tools only the owner's own turn held before one catalogue.
const FORMERLY_OWNER_TURN_ONLY: readonly ToolName[] = ['approve_shown', 'attach_file', 'connect_app', 'import_memories', 'list_medications', 'log_medication', 'owner_message_heard',
  'pause_autonomy', 'propose_standing_grant', 'raise_approval', 'react_to_message', 'read_import', 'review_experiment', 'revoke_standing_grant',
  'send_progress_note', 'set_experiment', 'set_quest', 'set_sleep_need', 'show_chart', 'show_health_chart', 'stop_medication', 'track_medication'];
const OPEN: RunToolFacts = { ownerTurn: true, chat: false, memoryWrites: true, workspaceOpen: true, longToTask: false };
const ARGS: Readonly<Partial<Record<ToolName, unknown>>> = {
  approve_shown: { approval_id: 'p1' },
  set_sleep_need: { minutes: 480 },
  track_medication: { name: 'Vitamin D', times: ['08:00'] },
  log_medication: { medication_id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', status: 'taken' },
  stop_medication: { medication_id: '7c9e6679-7425-40de-944b-e07fc1f90ae7' },
  propose_standing_grant: { class: 'calendar.move_own_block', window: { from: '09:00', to: '12:00' }, weekdays: [1, 2, 3, 4, 5] },
  revoke_standing_grant: { class: 'calendar.move_own_block' },
  end_run: { outcome: 'nothing_to_send', reason: 'Nothing new since the last run.' },
  workspace_read: { file_id: 'file-1', revision: 1 },
  read_drive: { action: 'recent' },
  remember: { kind: 'preference', text: 'Prefers mornings for deep work.', evidence_quote: 'mornings are best for deep work' },
  forget_memory: { topic: 'deep work', scope_note: 'the deep work note' },
};
const ROWS: readonly Readonly<{ tool: ToolName; run: Partial<RunToolFacts>; code: string }>[] = [
  ...(['approve_shown', 'set_sleep_need', 'track_medication', 'log_medication', 'stop_medication', 'propose_standing_grant', 'revoke_standing_grant'] as const)
    .map((tool) => ({ tool, run: { ownerTurn: false }, code: 'needs_owner_word' })),
  { tool: 'end_run', run: { chat: true }, code: 'not_in_chat' },
  { tool: 'workspace_read', run: { workspaceOpen: false }, code: 'workspace_closed' },
  { tool: 'read_drive', run: { longToTask: true }, code: 'use_start_task' },
  { tool: 'remember', run: { memoryWrites: false }, code: 'memory_writes_off' },
  { tool: 'forget_memory', run: { memoryWrites: false }, code: 'memory_writes_off' },
  { tool: 'forget_memory', run: { ownerTurn: false }, code: 'memory_writes_off' },
];
const REFUSALS = new Set(ROWS.map((row) => row.code));

const ran: string[] = [];
const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));
const handler = (name: ToolName): ToolHandler<unknown, unknown, ToolDispatcherContext> => ({
  name, description: `The ${name} tool.`, schema: z.object({}), trigger_allowlist: allowlist(name), autonomy_gated: false,
  handle: async () => { ran.push(name); return { ok: true, data: { done: true }, source_taint: null }; },
});
// An owner turn carries the owner's message, as the responder sets it; ownWords false is one with a quote or forward in it.
const context = (runTools?: RunToolFacts, ownWords = true): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null, sanitise, hasApproval: () => true,
  turnId: 'turn-1', session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.parse('2030-11-04T09:00:00Z') }), ...(runTools ? { runTools } : {}),
  ...(runTools?.ownerTurn ? { ownerMessage: { messageRef: 'm1', receivedAt: 0, ownWordsOnly: ownWords, words: 'forget the deep work note' }, runOrigin: 'owner' } : {}),
} as ToolDispatcherContext);
const once = async (tool: ToolName, call: LLMToolCall, runTools?: RunToolFacts, ownWords = true): Promise<ToolLoopEvent> => {
  ran.length = 0;
  const events: ToolLoopEvent[] = [];
  let round = 0;
  await runToolLoop({ handlers: tool === 'get_tasks' ? [handler(tool)] : [handler(tool), handler('get_tasks')], ctx: context(runTools, ownWords), maxSteps: 2, stableMenu: true, loader: harnessToolLoader, onTool: (event) => events.push(event),
    step: async () => (round++ === 0 ? { text: '', tool_calls: [call] } : { text: 'done' }) });
  return events[0]!;
};
const parsed = (event: ToolLoopEvent) => JSON.parse(event.output.split('\n[')[0]!) as Record<string, unknown>;
const direct = (tool: ToolName): LLMToolCall => ({ call_id: 'd', name: tool, arguments: JSON.stringify(ARGS[tool] ?? {}) });
const routed = (tool: ToolName): LLMToolCall => ({ call_id: 'u', name: USE_TOOL, arguments: JSON.stringify({ name: tool, arguments: ARGS[tool] ?? {} }) });

describe('a tool every run is shown, refused per call by what the run is', () => {
  for (const row of ROWS) {
    it(`${row.tool} with ${JSON.stringify(row.run)} is refused as ${row.code}, directly and through use_tool, and never runs`, async () => {
      const run = { ...OPEN, ...row.run };
      const byName = await once(row.tool, direct(row.tool), run);
      expect(ran).toEqual([]);
      const viaUse = await once(row.tool, routed(row.tool), run);
      expect(ran).toEqual([]);
      expect(parsed(byName)).toMatchObject({ ok: false, error_code: row.code, retryable: false });
      expect(parsed(viaUse)).toEqual(parsed(byName));
      expect(viaUse.code).toBe(byName.code);
    });
  }

  // The fake handlers return no real data, so a read's result may fail its own result check after it runs; what matters is
  // that the call reached the tool and no run refusal stopped it.
  it('lets each of those tools run when the run may use it, directly and through use_tool', async () => {
    for (const tool of new Set(ROWS.map((row) => row.tool))) {
      for (const call of [direct(tool), routed(tool)]) {
        const result = parsed(await once(tool, call, OPEN));
        expect(ran, `${tool} ${call.name}`).toEqual([tool]);
        expect(REFUSALS.has(String(result.error_code)), `${tool} ${call.name}`).toBe(false);
      }
    }
  });

  // A forget cannot be undone, so one the owner did not ask for in their own words goes on their card and does not run.
  it('a forget in an owner turn that is not all the owner\'s own words waits on the owner\'s card, directly and through use_tool', async () => {
    for (const call of [direct('forget_memory'), routed('forget_memory')]) {
      expect(parsed(await once('forget_memory', call, OPEN, false)), call.name).toMatchObject({ ok: false, error_code: 'taint_needs_approval' });
      expect(ran).toEqual([]);
    }
  });

  // A host that forgets to name its run's facts must not open every tool: it is checked as the strictest run.
  it('checks a run whose host names no run facts as the strictest run, directly and through use_tool', async () => {
    // end_run is refused only inside the owner's chat, and a run that names no facts is not one.
    for (const tool of new Set(ROWS.map((row) => row.tool).filter((tool) => tool !== 'end_run'))) {
      const expected = runToolRefusal(tool, STRICTEST_RUN);
      expect(expected, tool).not.toBeNull();
      for (const call of [direct(tool), routed(tool)]) {
        const result = parsed(await once(tool, call));
        expect(ran, `${tool} ${call.name}`).toEqual([]);
        expect(result, `${tool} ${call.name}`).toMatchObject({ ok: false, error_code: expected!.code });
      }
    }
    expect(runToolRefusal('read_notes', STRICTEST_RUN)).toBeNull();
  });
});

// Every member of each set the owner's turn hid tools by, not one representative: a tool added to a set later is refused too.
const SETS: readonly Readonly<{ set: string; tools: ReadonlySet<string>; run: Partial<RunToolFacts>; code: string }>[] = [
  { set: 'long (OWNER_TURN_LONG_TOOLS)', tools: OWNER_TURN_LONG_TOOLS, run: { longToTask: true }, code: 'use_start_task' },
  { set: 'workspace', tools: toolsWhere((record) => record.brain === 'workspace'), run: { workspaceOpen: false }, code: 'workspace_closed' },
  { set: 'owner\'s word', tools: toolsWhere((record) => record.ownerWord === true), run: { ownerTurn: false }, code: 'needs_owner_word' },
];
describe('every member of each set is refused, directly and through use_tool', () => {
  for (const { set, tools, run, code } of SETS) {
    it(`${set}: ${tools.size} tools refused as ${code}`, async () => {
      expect(tools.size).toBeGreaterThan(0);
      for (const tool of [...tools] as ToolName[]) {
        for (const call of [direct(tool), routed(tool)]) {
          const event = await once(tool, call, { ...OPEN, ...run });
          expect(ran, `${tool} ${call.name}`).toEqual([]);
          expect(parsed(event), `${tool} ${call.name}`).toMatchObject({ ok: false, error_code: code });
        }
      }
    });
  }
});

describe('runToolRefusal', () => {
  it('refuses nothing outside the rows: a read on a Waldo run with every fact closed', () => {
    expect(runToolRefusal('read_notes', { ownerTurn: false, chat: false, memoryWrites: false, workspaceOpen: false, longToTask: true })).toBeNull();
  });
  it('gives the one refusal shape, with the catalogue text', () => {
    expect(runToolRefusal('track_medication', { ...OPEN, ownerTurn: false })).toEqual(toolError('needs_owner_word'));
  });
  // Every tool a run with no owner message could not reach before; all but the owner's-word tools are now its to call.
  it('refuses a Waldo run only the owner-word tools among those that were owner-turn only', () => {
    const waldo: RunToolFacts = { ...OPEN, ownerTurn: false };
    const refused = FORMERLY_OWNER_TURN_ONLY.filter((tool) => runToolRefusal(tool, waldo) !== null).sort();
    expect(refused).toEqual(['approve_shown', 'log_medication', 'propose_standing_grant', 'revoke_standing_grant', 'set_sleep_need', 'stop_medication', 'track_medication']);
    for (const tool of ['read_import', 'import_memories', 'search_history', 'set_quest', 'list_medications', 'raise_approval'] as const) expect(runToolRefusal(tool, waldo), tool).toBeNull();
  });
  it('lets remember run on a Waldo run whose memory writes are on, as its own note, but never forget_memory', () => {
    const waldo = { ...OPEN, ownerTurn: false };
    expect(runToolRefusal('remember', waldo)).toBeNull();
    expect(runToolRefusal('forget_memory', waldo)?.code).toBe('memory_writes_off');
  });
});
