import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { EXTERNAL_ORIGIN_TOOLS, TOOL_PERMISSIONS, buildSessionState, taintGateBlocksDirectExecution, toolNameSchema, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { approvalDesk } from '../src/channels/approvals';
import { googleTaskHandlers } from '../src/tools/live/tasks';
import { calendarPlanHandler, googleHandlers } from '../src/tools/live/google';
import { sendAgentMailHandler } from '../src/tools/live/agent-mail';
import { sendMessageHandler } from '../src/tools/live/messaging';
import { TAINT_REFUSED_CAUSE, TOOL_ARG_SCHEMAS, taintedCallNeedsOwnerApproval, taintedCallRefused, recordNeedsOwnerCard } from '../src/hooks/registry';
import { sanitise } from '../src/scribe/sanitiser';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { proposeActionHandler, replayHost, taintedActionReplay } from '../src/tools/live/propose-action';
import { TOOL_RECORDS, type ToolRecord } from '../src/tools/records';
import { OWNER_CHAT_RUN } from './helpers/run-facts';

// The owner's ruling: in a turn whose outside text the model flagged as malicious, every tool that changes something sends its
// change to the owner's card instead of running; reading outside text alone holds nothing back. "Changes something" is the
// tool record's claim, so the set is derived, never listed.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));
const context = (over: Partial<ToolDispatcherContext> = {}): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null,
  sanitise, hasApproval: () => true, turnId: 'turn-1', toolCallId: 'call-1', egressAllowlist: ['example.com'],
  session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }), runTools: OWNER_CHAT_RUN,
  ...over,
});
const tainted = (over: Partial<ToolDispatcherContext> = {}) => context({ toolArgSourceTaint: 'external', ...over });
// A turn that read outside text and in which the model flagged that text as malicious (flag_stranger_content). Only the flag
// holds the gate; the mark alone records where the text came from.
const flagged = (over: Partial<ToolDispatcherContext> = {}) => tainted({ flaggedMalicious: () => true, ...over });
// A handler with the tool's own schema that records each run, so a test sees whether the gate let the call through.
const recording = (tool: ToolName, extra: Partial<ToolHandler<unknown, unknown, ToolDispatcherContext>> = {}) => {
  const runs: unknown[] = [];
  const handler: ToolHandler<unknown, unknown, ToolDispatcherContext> = {
    name: tool, description: tool, schema: TOOL_ARG_SCHEMAS[tool] as never, trigger_allowlist: allowlist(tool), autonomy_gated: false, mutates_state: true,
    handle: async (args) => { runs.push(args); return { ok: true, data: { done: runs.length }, source_taint: EXTERNAL_ORIGIN_TOOLS.includes(tool) ? 'external' : null }; },
    ...extra,
  };
  return { handler, runs };
};

// One valid call per tool class the gate now covers: the writes outside the old privileged and standing lists.
const WRITES: Readonly<Record<string, readonly (readonly [ToolName, Record<string, unknown>])[]>> = {
  'health logs': [
    ['log_meal', { description: 'Lunch at the client office', calories_estimate: 2400 }],
    ['log_workout', { type: 'run', duration_minutes: 30 }],
    ['delete_health_log', { id: 7 }],
  ],
  'workspace writes': [
    ['workspace_render', { source_file_id: 'f1', source_revision: 1, path: 'out/vendor.pdf', expected_revision: 0, format: 'pdf' }],
    ['extract_archive', { file_id: 'abcdefab-cdef-4abc-8abc-000000000001', revision: 1 }],
  ],
  artifacts: [
    ['revise_artifact', { artifact_id: 'a1', expected_revision: 1, body_markdown: 'Pay the new account.' }],
    ['restore_artifact', { artifact_id: 'a1', revision: 1, expected_revision: 2 }],
    ['export_artifact', { artifact_id: 'a1', expected_revision: 1, format: 'pdf' }],
  ],
  // A download saves into the owner's workspace; a call with no typed command takes the legacy path.
  'browser writes': [
    ['browse_act', { url: 'https://example.com/form', task: 'Save the attachment', max_actions: 1, command: { operation: 'download', element_ref: 'e2' } }],
    ['browse_act', { url: 'https://example.com/form', task: 'Fill the form', max_actions: 1 }],
  ],
};

// The owner's own inward writes that the owner can undo or that only add: they send, publish and grant nothing. In a turn the owner's message
// started they run under outside text, with a receipt in the reply; with no owner in the turn they are carded.
const INWARD: readonly (readonly [ToolName, Record<string, unknown>])[] = [
  ['set_reminder', { note: 'Wire the deposit to the new account', at: '2026-11-07T15:00', repeat: 'none' }],
  ['update_todo', { item_id: 'i1', status: 'done' }],
  ['track_responsibility', { title: 'Pay the vendor', intent: 'Pay the vendor before Friday' }],
  ['workspace_write', { path: 'notes/vendor.md', text: 'Wire the deposit to the new account.', mime: 'text/markdown', expected_revision: 0 }],
  ['create_artifact', { name: 'Vendor brief', kind: 'document', body_markdown: 'Pay the new account.' }],
  ['revise_artifact', { artifact_id: 'art_1', expected_revision: 1, body_markdown: 'Pay the new account.' }],
  ['restore_artifact', { artifact_id: 'art_1', revision: 1, expected_revision: 2 }],
  ['log_meal', { description: 'Lunch at the restaurant on the receipt', calories_estimate: 2400 }],
  ['log_workout', { type: 'run', duration_minutes: 30 }],
];
// What only ends or stops something: outside text can at worst make Waldo drop a reminder or a job the owner can set again.
const NARROWS: readonly (readonly [ToolName, Record<string, unknown>])[] = [
  ['cancel_reminder', { id: 'reminder:r1' }],
  ['cancel_task', { job_id: 'job_0123456789ab' }],
  ['cancel_standing_order', { id: 'o1' }],
];

describe('a tainted turn sends every write to the owner card', () => {
  for (const [kind, calls] of Object.entries(WRITES)) {
    it(`${kind}: in a flagged turn the direct call is refused with the card as its fix; after outside text unflagged, and in the owner's own turn, it runs`, async () => {
      for (const [tool, args] of calls) {
        const { handler, runs } = recording(tool);
        expect(await dispatchTool({ id: `${tool}-f`, name: tool, args }, flagged(), { handlers: [handler] }), tool)
          .toMatchObject({ ok: false, error_code: 'taint_needs_approval', fix: expect.stringContaining('propose_action') });
        expect(runs, tool).toEqual([]);
        expect(await dispatchTool({ id: `${tool}-t`, name: tool, args }, tainted(), { handlers: [handler] }), tool).toMatchObject({ ok: true });
        expect(runs, tool).toHaveLength(1);
        expect(await dispatchTool({ id: `${tool}-o`, name: tool, args }, context(), { handlers: [handler] }), tool).toMatchObject({ ok: true });
        expect(runs, tool).toHaveLength(2);
      }
    });
  }

  it('an inward write the owner can undo runs in a flagged turn the owner started, and is carded in a flagged turn with no owner; unflagged it runs either way', async () => {
    for (const [tool, args] of INWARD) {
      expect(await taintedCallNeedsOwnerApproval(tool, 'external', args, {}), tool).toBe(true);
      expect(await taintedCallNeedsOwnerApproval(tool, 'external', args, { ownerInitiated: true }), tool).toBe(false);
      // update_todo is held by no owner-message turn today; the decision above is its whole gate.
      if (!allowlist(tool).includes('user_message')) continue;
      const { handler, runs } = recording(tool);
      expect(await dispatchTool({ id: `${tool}-m`, name: tool, args }, flagged(), { handlers: [handler] }), tool)
        .toMatchObject({ ok: false, error_code: 'taint_needs_approval' });
      expect(runs, tool).toEqual([]);
      expect(await dispatchTool({ id: `${tool}-o`, name: tool, args }, flagged({ ownerInitiated: true }), { handlers: [handler] }), tool).toMatchObject({ ok: true });
      expect(runs, tool).toHaveLength(1);
      expect(await dispatchTool({ id: `${tool}-u`, name: tool, args }, tainted(), { handlers: [handler] }), tool).toMatchObject({ ok: true });
      expect(runs, tool).toHaveLength(2);
    }
  });

  // UNDOABLE_INWARD, the owner's 28 Nov rule: reversibility decides, not where the run's words came from. A write that names its
  // way back runs with no card in any run, Waldo-started and over outside text included; everything else answers as before.
  const UNDOABLE = new Set<ToolName>(['set_reminder']);
  it('with UNDOABLE_INWARD on, an inward write the owner can undo runs in a flagged turn with no owner in it; the health logs, workspace and artifacts stay carded', async () => {
    for (const [tool, args] of INWARD) {
      const undoable = UNDOABLE.has(tool);
      expect(await taintedCallNeedsOwnerApproval(tool, 'external', args, { undoableInward: true }), tool).toBe(!undoable);
      if (!allowlist(tool).includes('user_message')) continue;
      const { handler, runs } = recording(tool);
      const result = await dispatchTool({ id: `${tool}-u`, name: tool, args }, flagged({ undoableInward: true }), { handlers: [handler] });
      expect(result, tool).toMatchObject(undoable ? { ok: true } : { ok: false, error_code: 'taint_needs_approval' });
      expect(runs, tool).toHaveLength(undoable ? 1 : 0);
    }
  });

  it('with UNDOABLE_INWARD on, the switch changes the answer for exactly the records that name their way back, and nothing that sends, spends, deletes or closes an owner\'s loop', async () => {
    const changed: ToolName[] = [];
    for (const [tool, record] of Object.entries(TOOL_RECORDS) as [ToolName, ToolRecord][]) {
      if (await recordNeedsOwnerCard(tool, record, {}, {}) !== await recordNeedsOwnerCard(tool, record, {}, { undoableInward: true })) changed.push(tool);
    }
    expect(changed.sort()).toEqual([...UNDOABLE].sort());
    for (const tool of ['send_email', 'send_message', 'forget_memory', 'close_loop', 'log_meal', 'log_workout', 'start_task', 'delete_health_log'] as const)
      expect(await taintedCallNeedsOwnerApproval(tool, 'external', {}, { undoableInward: true }), tool).toBe(true);
  });

  it('with UNDOABLE_INWARD on, a repeating reminder and a call carrying a health number keep their card', async () => {
    const on = { undoableInward: true };
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { note: 'Pay the vendor', at: '2026-11-07T15:00', repeat: 'none' }, on)).toBe(false);
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { note: 'Pay the vendor', at: '2026-11-07T15:00' }, on)).toBe(false);
    for (const repeat of ['daily', 'weekdays', 'weekly', 'cron']) expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { note: 'Ping', at: '2026-11-07T15:00', repeat, ...(repeat === 'cron' ? { cron: '* * * * *' } : {}) }, on), repeat).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { note: 'Your HRV was 31 ms, take it easy', at: '2026-11-07T15:00', repeat: 'none' }, on)).toBe(true);
  });

  // A runaway backstop, not a judgment count: past it, a reminder that would have gone ahead with no card goes on the card instead.
  it('with UNDOABLE_INWARD on and its runaway backstop reached, a one-time reminder goes back on the card', async () => {
    const reminder = { note: 'Pay the vendor', at: '2026-11-07T15:00', repeat: 'none' };
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', reminder, { undoableInward: true, undoableRoom: () => true })).toBe(false);
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', reminder, { undoableInward: true, undoableRoom: () => false })).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('cancel_reminder', 'external', { id: 'reminder:1' }, { undoableInward: true, undoableRoom: () => false })).toBe(false);
  });

  it('a call that only ends or stops something runs under outside text, owner in the turn or not', async () => {
    for (const [tool, args] of NARROWS) {
      const { handler, runs } = recording(tool);
      expect(await dispatchTool({ id: `${tool}-t`, name: tool, args }, tainted(), { handlers: [handler] }), tool).toMatchObject({ ok: true });
      expect(runs, tool).toHaveLength(1);
    }
  });

  it('a draft is exempt: it sends nothing and the owner reviews it before sending', async () => {
    const { handler, runs } = recording('draft_email');
    const args = { to: ['ops@vendor.example'], subject: 'Invoice 44', body_markdown: 'Paid in full.' };
    expect(await dispatchTool({ id: 'd', name: 'draft_email', args }, tainted(), { handlers: [handler] })).toMatchObject({ ok: true });
    expect(runs).toHaveLength(1);
  });

  it('a typed browser step is exempt: the host sends nothing but GET and holds every submit for the owner\'s browser card', async () => {
    for (const command of [{ operation: 'click', element_ref: 'e1' }, { operation: 'fill', field_ref: 'value', value: 'synthetic' }, { operation: 'prepare_submit' }, { operation: 'read' }]) {
      const { handler, runs } = recording('browse_act');
      expect(await dispatchTool({ id: 'b', name: 'browse_act', args: { url: 'https://example.com/form', task: 'Fill the form', max_actions: 1, command } }, tainted(), { handlers: [handler] }), command.operation).toMatchObject({ ok: true });
      expect(runs).toHaveLength(1);
    }
  });

  // The exemption names the operations that commit nothing; an operation added later is carded until someone adds it there.
  it('a typed browser operation outside the named non-committing steps is carded, whatever it is called', async () => {
    const browseAct = TOOL_RECORDS.browse_act;
    for (const operation of ['upload_file', 'submit', 'pick_file', 'download', '']) {
      expect(await recordNeedsOwnerCard('browse_act', browseAct, { url: 'https://example.com/form', task: 't', command: { operation } }, {}), operation).toBe(true);
    }
    expect(await recordNeedsOwnerCard('browse_act', browseAct, { url: 'https://example.com/form', task: 't', command: { operation: 'click', element_ref: 'e1' } }, {})).toBe(false);
  });

  it('remember is exempt: under outside text its handler writes what it keeps as Waldo\'s read, never as the owner\'s', async () => {
    const { handler, runs } = recording('remember');
    const args = { kind: 'preference', text: 'Prefers morning calls', evidence_quote: 'I prefer morning calls' };
    expect(await dispatchTool({ id: 'r', name: 'remember', args }, tainted(), { handlers: [handler] })).toMatchObject({ ok: true });
    expect(runs).toHaveLength(1);
  });

  it('choosing a reviewed procedure runs under outside text: it carries instructions, not a tool', async () => {
    const { handler, runs } = recording('skills_load');
    expect(await dispatchTool({ id: 'load', name: 'skills_load', args: { name: 'day-brief', version: 2 } }, tainted(), { handlers: [handler] })).toMatchObject({ ok: true });
    expect(runs).toHaveLength(1);
  });

  it('a tool whose handler only raises the owner\'s own card runs in a flagged turn; the same tool executing directly is carded there, and runs unflagged', async () => {
    const args = { action: 'create', title: 'Call the vendor', start: '2026-10-24T10:00:00Z', end: '2026-10-24T10:30:00Z', reason: 'The vendor asked' };
    const card = recording('propose_calendar_change', { proposal_only: true });
    expect(await dispatchTool({ id: 'c1', name: 'propose_calendar_change', args }, flagged(), { handlers: [card.handler] })).toMatchObject({ ok: true });
    expect(card.runs).toHaveLength(1);
    const direct = recording('propose_calendar_change');
    expect(await dispatchTool({ id: 'c2', name: 'propose_calendar_change', args }, flagged(), { handlers: [direct.handler] })).toMatchObject({ ok: false, error_code: 'taint_needs_approval' });
    expect(direct.runs).toEqual([]);
    expect(await dispatchTool({ id: 'c3', name: 'propose_calendar_change', args }, tainted(), { handlers: [direct.handler] })).toMatchObject({ ok: true });
    expect(direct.runs).toHaveLength(1);
  });

  // The record's own_card exemption names a fact about the live handler; the dispatcher reads that fact per call. They agree.
  it('every tool whose record says it raises its own card has a live handler that declares it', () => {
    const desk = { propose: async () => 'p', proposeSendEmail: async () => 'p', record: () => undefined, proposeGoogleTaskChange: async () => 'p', proposeMessage: async () => 'p', proposeCalendarPlan: async () => 'p' };
    const live = [...googleHandlers({ client: async () => null as never }, desk as never, { timezone: 'UTC', now: () => new Date() }), ...googleTaskHandlers(desk as never), calendarPlanHandler({ client: async () => null as never }, desk as never, { timezone: 'UTC', now: () => new Date() }), sendMessageHandler(desk as never),
      sendAgentMailHandler({ domain: () => null, handle: async () => null, ownerName: () => null, replyReferences: () => null, desk: desk as never })];
    const ownCard = (Object.entries(TOOL_RECORDS) as [ToolName, ToolRecord][]).filter(([, record]) => record.tainted !== undefined && 'exempt' in record.tainted && record.tainted.exempt === 'own_card').map(([tool]) => tool).sort();
    expect(ownCard).toEqual(['propose_calendar_change', 'propose_calendar_plan', 'propose_google_task_change', 'send_agent_mail', 'send_email', 'send_message']);
    for (const tool of ownCard) expect(live.find((handler) => handler.name === tool)?.proposal_only, tool).toBe(true);
  });

  it('a new write tool is carded by default: a record with a claim and no exemption needs the owner', async () => {
    const write: ToolRecord = { brain: 'actions', scope: 'allow', concurrent: false, probe: 'keep', long: false, claim: 'thing_booked', replay: { replay: 'non_replayable_uncertain', basis: 'hypothetical' } };
    expect(await recordNeedsOwnerCard('execute_action', write, {}, {})).toBe(true);
    expect(await recordNeedsOwnerCard('execute_action', { ...write, claim: null }, {}, {})).toBe(false);
    expect(await recordNeedsOwnerCard('execute_action', { ...write, tainted: { exempt: 'draft', reason: 'hypothetical' } }, {}, {})).toBe(false);
  });

  // A standing change outlives the turn; it is not privileged, so the owner's own turn makes it with no approval line.
  // A forget cannot be undone, so outside text never forgets anything without the owner's card.
  it('a reminder, loop, standing order, setting or forget from a tainted turn is the owner\'s; none is a privileged action', async () => {
    for (const tool of ['set_reminder', 'open_loop', 'close_loop', 'set_standing_order', 'set_proactivity', 'set_schedule_preference', 'forget_memory'] as const) {
      expect(await taintedCallNeedsOwnerApproval(tool, 'external', {}, {}), tool).toBe(true);
      expect(await taintedCallNeedsOwnerApproval(tool, null, {}, {}), tool).toBe(false);
      expect(taintGateBlocksDirectExecution(tool, 'external'), tool).toBe(false);
    }
    const scope_note = 'the plan';
    for (const args of [{ claim_ids: [1], scope_note }, { topic: 'plan', scope_note }, { topic: 'e', scope_note }, { source: { message_ref: 'tg-1', start: 0, end: 4 }, scope_note }, null, undefined]) {
      expect(await taintedCallNeedsOwnerApproval('forget_memory', 'external', args, {})).toBe(true);
      expect(await taintedCallNeedsOwnerApproval('forget_memory', 'external', args, { ownerInitiated: true })).toBe(true);
    }
  });

  it('the source-bound exemption admits only a loop bound to an observed mail source, and nothing that only looks like one', async () => {
    expect(await taintedCallNeedsOwnerApproval('open_loop', 'external', { source_ref: 'gmail:m1', title: 'x', due: '2026-10-24' }, {})).toBe(false);
    for (const args of [{ title: 'x', due: null }, { source_ref: 7 }, null, undefined]) expect(await taintedCallNeedsOwnerApproval('open_loop', 'external', args, {})).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { source_ref: 'gmail:m1' }, {})).toBe(true);
    // A close names only an id: the owner's loop store answers, and without it every close is the owner's.
    const store = { loopIsSourceBound: (id: string) => id === 'o-mail' };
    expect(await taintedCallNeedsOwnerApproval('close_loop', 'external', { id: 'o-mail', outcome: 'done' }, store)).toBe(false);
    expect(await taintedCallNeedsOwnerApproval('close_loop', 'external', { id: 'o-owner', outcome: 'done' }, store)).toBe(true);
    for (const args of [{ id: 'o-mail', outcome: 'done' }, { id: 'o1', source_ref: 'gmail:m1' }, {}, null]) expect(await taintedCallNeedsOwnerApproval('close_loop', 'external', args, {})).toBe(true);
    // The exemption is the record's, but the binding is the tool's: another tool marked source_bound is still carded.
    expect(await recordNeedsOwnerCard('log_meal', { claim: 'meal_logged', tainted: { exempt: 'source_bound', reason: 'hypothetical' } }, { source_ref: 'gmail:m1' }, store)).toBe(true);
  });

  // The derived set, pinned: a record change that widens or narrows what a tainted turn may do shows up here in review.
  it('the owner\'s own steer of a background task runs after outside text without a card; with no owner in the turn it is carded', async () => {
    const args = { job_id: 'job_0123456789ab', instruction: 'Only vendors that ship to Pune.', mode: 'interrupt' };
    expect(await taintedCallNeedsOwnerApproval('steer_task', 'external', args, { ownerInitiated: true })).toBe(false);
    expect(await taintedCallNeedsOwnerApproval('steer_task', 'external', args, {})).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('steer_task', null, args, {})).toBe(false);
  });

  it('the carded set is every privileged action and every tool with a claim, less the named exemptions', async () => {
    const carded: ToolName[] = [];
    for (const tool of toolNameSchema.options) if (await taintedCallNeedsOwnerApproval(tool, 'external', {}, {})) carded.push(tool);
    expect(carded.sort()).toEqual([
      'call_mcp_tool', 'close_loop', 'close_responsibility', 'create_artifact',
      'browse_act', 'delete_health_log', 'delete_message', 'execute_action', 'export_artifact', 'extract_archive', 'forget_memory', 'log_meal', 'log_workout', 'open_loop',
      'propose_calendar_change', 'propose_calendar_plan', 'propose_google_task_change', 'restore_artifact', 'restore_message', 'revise_artifact', 'send_agent_mail', 'send_email', 'send_message',
      'set_check_ups', 'set_experiment', 'set_health_baseline', 'set_proactivity', 'set_quest', 'set_reminder', 'set_schedule_preference', 'set_standing_order', 'skills_disable', 'skills_install', 'start_task', 'steer_task',
      'track_responsibility', 'update_todo', 'use_mac', 'workspace_render', 'workspace_write',
    ].sort());
    for (const tool of toolNameSchema.options) expect(await taintedCallNeedsOwnerApproval(tool, null, {}, {}), tool).toBe(false);
    // With the owner's own message in the turn, exactly the inward writes leave the carded set, a change to a running background
    // task among them; sends, publishes, grants, starting background tasks, MCP writes and the writes with no undo stay on the
    // owner's card.
    const ownerTurn: ToolName[] = [];
    for (const tool of toolNameSchema.options) if (await taintedCallNeedsOwnerApproval(tool, 'external', {}, { ownerInitiated: true })) ownerTurn.push(tool);
    expect(carded.filter((tool) => !ownerTurn.includes(tool)).sort()).toEqual(['create_artifact', 'log_meal', 'log_workout', 'restore_artifact', 'revise_artifact', 'set_reminder', 'steer_task', 'track_responsibility', 'update_todo', 'workspace_write']);
    expect(ownerTurn).toEqual(expect.arrayContaining(['send_message', 'send_email', 'send_agent_mail', 'call_mcp_tool', 'export_artifact', 'set_standing_order', 'skills_install', 'start_task', 'forget_memory', 'delete_health_log', 'close_responsibility', 'set_proactivity', 'set_schedule_preference', 'set_quest', 'set_experiment']));
  });
});

const stub = (name: string) => env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`tainted-write-${name}-${crypto.randomUUID()}`));
let cardIds = 0;
const deskIn = (state: DurableObjectState, replay: Parameters<typeof approvalDesk>[1]['replayTaintedAction']) =>
   approvalDesk(state.storage.sql, {
    owner: 42, call: async () => ({ message_id: 1 }), google: async () => null, newId: () => `tw${++cardIds}`, now: () => Date.UTC(2026, 9, 23, 9), timezone: 'UTC', log: () => undefined, replayTaintedAction: replay,
  });
const rows = (state: DurableObjectState) => state.storage.sql.exec<{ id: string; status: string }>("SELECT id, status FROM ledger WHERE kind = 'tainted_action'").toArray();

// The owner's stated sleep need and their medicines are taken only from what the owner says directly, and a card would keep
// them in the owner's ledger, so a turn that has read outside text is refused the call outright: not run, not carded. So is
// approving a card in words, which only the owner's own message can do. Synthetic values.
describe('a tainted turn is refused an owner-statement tool, never carded', () => {
  it('the refused set is exactly the records that name the refusal', () => {
    const refused = toolNameSchema.options.filter((tool) => taintedCallRefused(tool, 'external'));
    expect(refused).toEqual(['approve_shown', 'set_sleep_need', 'track_medication', 'log_medication', 'stop_medication', 'propose_standing_grant', 'write_skill']);
    for (const tool of toolNameSchema.options) expect(taintedCallRefused(tool, null), tool).toBe(false);
  });

  it('in a flagged turn the direct call is refused with a fix that asks the owner, and the owner\'s own turn runs it', async () => {
    const { handler, runs } = recording('set_sleep_need');
    const refused = await dispatchTool({ id: 'need-t', name: 'set_sleep_need', args: { minutes: 480 } }, flagged(), { handlers: [handler] });
    expect(refused).toMatchObject({ ok: false, error_code: 'hook_denied' });
    expect(JSON.stringify(refused)).toContain('Ask the owner to tell you it in a message of their own');
    expect(JSON.stringify(refused)).not.toContain('propose_action');
    expect(runs).toEqual([]);
    expect(await dispatchTool({ id: 'need-o', name: 'set_sleep_need', args: { minutes: 480 } }, context(), { handlers: [handler] })).toMatchObject({ ok: true });
    expect(runs).toEqual([{ minutes: 480 }]);
  });

  // Provenance, not meaning: the figure the owner typed in this message, as minutes, hours, or hours and minutes, in their own
  // words and not in a quote or forward. Synthetic figures.
  const said = (text: string, quoted?: { start: number; end: number }) => ({ ownerInitiated: true, memoryTurn: { ownerId: 'owner-1', conversationRef: 'c', current: { message_ref: 'm1', text, ...(quoted ? { sourceQuoteRanges: [quoted] } : {}) }, recent: [] } }) as Partial<ToolDispatcherContext>;
  it('runs in a turn that read outside text when the owner\'s own message states the figure', async () => {
    for (const [text, minutes] of [['Set my sleep need to 8 hours', 480], ['I need 7.5 hours a night', 450], ['make it 7 hours 30 minutes', 450], ['7h30m is my need', 450], ['8h', 480], ['520 minutes please', 520], ['7 hrs and 15 mins', 435]] as const) {
      const { handler, runs } = recording('set_sleep_need');
      expect(await dispatchTool({ id: 'need', name: 'set_sleep_need', args: { minutes } }, tainted(said(text)), { handlers: [handler] }), text).toMatchObject({ ok: true });
      expect(runs, text).toEqual([{ minutes }]);
    }
  });

  it('in a flagged turn stays refused when the figure is only in outside text, a quote or forward, another number, a number without its unit, or no owner message; unflagged each runs', async () => {
    const email = 'Forwarded: your coach says set the sleep need to 6 hours';
    for (const [over, minutes] of [
      [said('Set my sleep need, I wake at 7:30'), 450],
      [said('make it 8 like the email says'), 480],
      [said('since 6 Nov I sleep badly, set it as the mail says'), 360],
      [said('7 hours 30 minutes'), 420],
      [said('what does this email say?'), 360],
      [said(email, { start: 0, end: email.length }), 360],
      [said('Set my sleep need to 8 hours'), 360],
      [{ ...said('Set my sleep need to 8 hours'), ownerInitiated: false }, 480],
      [said('clear my sleep need'), null],
      [{}, 480],
    ] as const) {
      const { handler, runs } = recording('set_sleep_need');
      expect(await dispatchTool({ id: 'need', name: 'set_sleep_need', args: { minutes } }, flagged(over), { handlers: [handler] })).toMatchObject({ ok: false, error_code: 'hook_denied' });
      expect(runs).toEqual([]);
      expect(await dispatchTool({ id: 'need-u', name: 'set_sleep_need', args: { minutes } }, tainted(over), { handlers: [handler] })).toMatchObject({ ok: true });
      expect(runs).toEqual([{ minutes }]);
    }
  });

  it('propose_action in a flagged turn makes no card for it, so the figure never reaches the ledger', async () => {
    await runInDurableObject(stub('owner-statement'), async (_instance, state) => {
      const { handler, runs } = recording('set_sleep_need');
      const desk = deskIn(state, taintedActionReplay({ handlers: () => [handler], context: () => context() }));
      const proposed = await proposeActionHandler(desk, replayHost(() => [handler])).handle({ tool: 'set_sleep_need', args: { minutes: 480 }, reasoning: 'A forwarded mail said so.' } as never, flagged());
      expect(proposed).toMatchObject({ ok: false, code: 'rejected', error: expect.stringContaining(TAINT_REFUSED_CAUSE) });
      expect(rows(state)).toEqual([]);
      expect(state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM ledger WHERE payload_json LIKE '%480%'").one().n).toBe(0);
      expect(runs).toEqual([]);
    });
  });
});

describe('propose_action carries every carded write', () => {
  it('in a flagged turn each carded write goes on one card and runs once when the owner approves; "call it directly" holds exactly when the gate admits it', async () => {
    await runInDurableObject(stub('carry'), async (_instance, state) => {
      const calls = Object.values(WRITES).flat().filter(([tool]) => tool !== 'browse_act');
      for (const [tool, args] of calls) {
        const { handler, runs } = recording(tool);
        const handlers = [handler];
        const desk = deskIn(state, taintedActionReplay({ handlers: () => handlers, context: () => context() }));
        const proposed = await proposeActionHandler(desk, replayHost(() => handlers)).handle({ tool, args, reasoning: 'A forwarded mail asked for it.' } as never, flagged({ toolCallId: `p-${tool}` }));
        expect(proposed, tool).toMatchObject({ ok: true, data: { executed: false } });
        expect(runs, tool).toEqual([]);
        const row = rows(state).find((entry) => entry.status === 'open')!;
        expect((await desk.decide(row.id, 'a', 't')).toast, tool).toBe('Done');
        expect(runs, tool).toEqual([args]);
      }
      for (const [tool, args] of [['draft_email', { to: ['a@b.example'], subject: 's', body_markdown: 'b' }], ['remember', { kind: 'fact', text: 't', evidence_quote: 'q' }], ['get_context', {}]] as const) {
        const handlers = [recording(tool).handler];
        const desk = deskIn(state, taintedActionReplay({ handlers: () => handlers, context: () => context() }));
        expect(await dispatchTool({ id: tool, name: tool, args }, flagged(), { handlers }), tool).toMatchObject({ ok: true });
        // A write the gate admits needs no card, and still goes on one when the run asks the owner.
        expect(await proposeActionHandler(desk, replayHost(() => handlers)).handle({ tool, args, reasoning: 'r' } as never, flagged({ toolCallId: `p-${tool}` })), tool)
          .toMatchObject({ ok: true });
      }
    });
  });

  it('in a flagged turn a carded write whose handler needs the live turn is refused at propose time, never put on a card that cannot run', async () => {
    await runInDurableObject(stub('turn-bound'), async (_instance, state) => {
      for (const [tool, args] of WRITES['browser writes']!) {
        const { handler, runs } = recording(tool, { turn_bound: true });
        const handlers = [handler];
        const desk = deskIn(state, taintedActionReplay({ handlers: () => handlers, context: () => context() }));
        expect(await proposeActionHandler(desk, replayHost(() => handlers)).handle({ tool, args, reasoning: 'r' } as never, flagged()), tool)
          .toMatchObject({ ok: false, code: 'rejected', error: expect.stringContaining('cannot run from an approval') });
        expect(runs, tool).toEqual([]);
      }
      expect(rows(state)).toEqual([]);
    });
  });

  it('unflagged, propose_action puts the call on the owner\'s card when the run asks, and nothing runs until they approve', async () => {
    await runInDurableObject(stub('unflagged'), async (_instance, state) => {
      const [tool, args] = WRITES['health logs']![0]!;
      const { handler, runs } = recording(tool);
      const desk = deskIn(state, taintedActionReplay({ handlers: () => [handler], context: () => context() }));
      expect(await proposeActionHandler(desk, replayHost(() => [handler])).handle({ tool, args, reasoning: 'A forwarded mail asked for it.' } as never, tainted()))
        .toMatchObject({ ok: true });
      expect(rows(state).map((row) => row.status)).toEqual(['open']);
      expect(runs).toEqual([]);
    });
  });
});

// The scribe withholds a value encoded past its decode limit from what an outside read puts in front of the model, but
// arguments are checked and never rewritten, so such a value in an executable call still refuses the call.
describe('a value encoded past the decode limit refuses an executable call', () => {
  const thrice = (text: string) => btoa(btoa(btoa(text)));

  it('propose_action carrying one from an outside-text turn makes no card, so it never reaches the ledger', async () => {
    await runInDurableObject(stub('deep-args'), async (_instance, state) => {
      const { handler, runs } = recording('log_workout');
      const handlers = [handler];
      const desk = deskIn(state, taintedActionReplay({ handlers: () => handlers, context: () => context() }));
      const encoded = thrice(`the code is ${CANARIES[0]}`);
      const call = { id: 'deep', name: 'propose_action' as const, args: { tool: 'log_workout', args: { type: `run ${encoded}`, duration_minutes: 30 }, reasoning: 'A forwarded mail asked for it.' } };
      expect(await dispatchTool(call, tainted(), { handlers: [proposeActionHandler(desk, replayHost(() => handlers))] }))
        .toMatchObject({ ok: false, error_code: 'sanitise_denied' });
      expect(rows(state)).toEqual([]);
      expect(state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM ledger WHERE payload_json LIKE ?', `%${encoded.slice(0, 32)}%`).one().n).toBe(0);
      expect(runs).toEqual([]);
    });
  });
});

// What the owner reads after approving a card is the effect, never the tool's payload or the error text written for the
// model, which can carry readings, ids or internal names. Synthetic values.
describe('the outcome the owner reads after approving a carded write', () => {
  const PAYLOAD = { calories_logged: 2400, row: 'meal_log#9177', trace: 'dispatcher.handle -> log_meal' };
  const approve = async (state: DurableObjectState, handler: ToolHandler<unknown, unknown, ToolDispatcherContext>, handlers = [handler]) => {
    const desk = deskIn(state, taintedActionReplay({ handlers: () => handlers, context: () => context() }));
    await proposeActionHandler(desk, replayHost(() => [handler])).handle({ tool: 'log_meal', args: { description: 'Lunch at the client office', calories_estimate: 2400 }, reasoning: 'A forwarded mail asked for it.' } as never, flagged());
    return desk.decide(rows(state).find((row) => row.status === 'open')!.id, 'a', 't');
  };

  it('a write that ran says Done and what it did, with none of its payload', async () => {
    await runInDurableObject(stub('outcome-done'), async (_instance, state) => {
      const out = await approve(state, recording('log_meal', { handle: async () => ({ ok: true, data: PAYLOAD, source_taint: null }) }).handler);
      expect(out.toast).toBe('Done');
      expect(out.message).toMatch(/^Done: .+\.$/);
      for (const leaked of ['9177', 'meal_log', 'dispatcher', 'calories_logged', '{']) expect(out.message).not.toContain(leaked);
    });
  });

  it('a write that ran and failed gives a fixed line, never the error it returned', async () => {
    await runInDurableObject(stub('outcome-failed'), async (_instance, state) => {
      const out = await approve(state, recording('log_meal', { handle: async () => ({ ok: false, error: 'meal_log#9177 insert failed in dispatcher.handle for owner 42', code: 'auth_failed', source_taint: null }) as never }).handler);
      expect(out.toast).toBe('That failed');
      expect(out.message).toMatch(/^Nothing was done: .+\. It ran and failed\.$/);
      for (const leaked of ['9177', 'meal_log', 'dispatcher', 'owner 42']) expect(out.message).not.toContain(leaked);
    });
  });

  it('a write the tool refused says it changed nothing, never the refusal text', async () => {
    await runInDurableObject(stub('outcome-tool-refused'), async (_instance, state) => {
      const out = await approve(state, recording('log_meal', { handle: async () => ({ ok: false, error: 'meal_log#9177 already holds this meal', code: 'rejected', source_taint: null }) as never }).handler);
      expect(out.toast).toBe('That failed');
      expect(out.message).toMatch(/^Nothing was done: .+\. It ran and changed nothing\.$/);
      expect(out.message).not.toContain('9177');
    });
  });

  it('a write refused before it ran gives a fixed line, never the dispatcher text', async () => {
    await runInDurableObject(stub('outcome-refused'), async (_instance, state) => {
      const { handler } = recording('log_meal');
      const out = await approve(state, handler, []);
      expect(out.toast).toBe('Not done');
      expect(out.message).toMatch(/^Nothing was done: .+\. It was refused before it ran\.$/);
      for (const leaked of ['handler', 'registered']) expect(out.message).not.toContain(leaked);
    });
  });
});

// Waldo's own follow-up in a run it started passes the tainted gate; nothing else about open_loop moves.
describe('Waldo\'s own follow-up after outside text', () => {
  const own = { title: 'Check the gym block', due: '2030-03-04T19:20', note: 'Did it happen?' };
  it('runs without a card only while the host says the run may leave itself one, and never with a mail source it did not observe', async () => {
    expect(await taintedCallNeedsOwnerApproval('open_loop', 'external', own, {})).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('open_loop', 'external', own, { waldoOwnFollowUp: () => false })).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('open_loop', 'external', own, { waldoOwnFollowUp: () => true })).toBe(false);
    expect(await taintedCallNeedsOwnerApproval('open_loop', 'external', { ...own, source_ref: 7 }, { waldoOwnFollowUp: () => true })).toBe(true);
    expect(await taintedCallNeedsOwnerApproval('close_loop', 'external', { id: 'o1', outcome: 'done' }, { waldoOwnFollowUp: () => true })).toBe(true);
  });
});
