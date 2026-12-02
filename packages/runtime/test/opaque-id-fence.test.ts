import { describe, expect, it } from 'vitest';
import { TOOL_PERMISSIONS, buildSessionState, type LLMToolCall, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { runToolLoop, type ToolLoopEvent } from '../src/conversation/tool-loop';
import { keepOpaqueIds, opaqueIdFields, opaqueIdPattern } from '../src/hooks/opaque-ids';
import { TOOL_ARG_SCHEMAS } from '../src/hooks/registry';
import { sanitise } from '../src/scribe/sanitiser';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { FIND_TOOLS, USE_TOOL, harnessToolLoader } from '../src/tools/loader';

// An opaque id in a tool's arguments is checked with the call and never rewritten; the card-number fence stays on free text.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
// A Luhn-valid test card number inside an otherwise valid 64-hex key: the sanitiser used to redact it and break the key.
const CARD = '4111111111111111';
const KEY_WITH_CARD = `ab${CARD}${'c'.repeat(46)}`;
const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter(trigger => TOOL_PERMISSIONS[trigger].includes(tool));
const context = (): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null, sanitise, hasApproval: () => true,
  turnId: 'turn-1', toolCallId: 'call-1', runOrigin: 'owner', session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }),
} as ToolDispatcherContext);
const received: unknown[] = [];
const sendMessage: ToolHandler<unknown, unknown, ToolDispatcherContext> = {
  name: 'send_message', description: 'Send a message on one of the owner\'s channels.', schema: TOOL_ARG_SCHEMAS.send_message as never, trigger_allowlist: allowlist('send_message'),
  autonomy_gated: false, mutates_state: true, proposal_only: true,
  handle: async args => { received.push(args); return { ok: true, data: { proposal_id: 'p1' }, source_taint: null }; },
};
// A tool outside the core set, so the run is offered find_tools and use_tool at all.
const getTasks: ToolHandler<unknown, unknown, ToolDispatcherContext> = {
  name: 'get_tasks', description: 'Read the owner\'s tasks.', schema: TOOL_ARG_SCHEMAS.get_tasks as never, trigger_allowlist: allowlist('get_tasks'), autonomy_gated: false,
  handle: async () => ({ ok: true, data: { tasks: [] }, source_taint: null }),
};
const args = (key: string, content = 'On my way, ten minutes out.') => ({ channel: 'whatsapp', content, idempotency_key: key });

const direct = async (call: Record<string, unknown>) => {
  received.length = 0;
  return { result: await dispatchTool({ id: 'c1', name: 'send_message', args: call }, context(), { handlers: [sendMessage] }), received: [...received] };
};
const throughUseTool = async (call: Record<string, unknown>) => {
  received.length = 0;
  const events: ToolLoopEvent[] = [];
  const calls: LLMToolCall[][] = [
    [{ call_id: 'f', name: FIND_TOOLS, arguments: JSON.stringify({ names: ['send_message'] }) }],
    [{ call_id: 'u', name: USE_TOOL, arguments: JSON.stringify({ name: 'send_message', arguments: call }) }],
  ];
  let round = 0;
  await runToolLoop({ handlers: [sendMessage, getTasks], ctx: context(), maxSteps: 3, stableMenu: true, loader: harnessToolLoader, onTool: event => events.push(event),
    step: async () => { const next = calls[round++]; return next ? { text: '', tool_calls: next } : { text: 'done' }; } });
  // use_tool routes to the named call, so the second event is send_message's own dispatch.
  expect(events.map(event => event.call.name)).toEqual([FIND_TOOLS, 'send_message']);
  return { result: JSON.parse(events.at(-1)!.output.split('\n[')[0]!) as Record<string, unknown>, received: [...received] };
};

// Random 64-hex keys, each with a random Luhn-valid 16-digit card number at a random place, set off by letters so the card fence
// reads it as one. Seeded, so the sweep is the same keys on every run. Uniformly random keys almost never hold a run the fence
// takes for a card (none in 2000 here); a model-written key or a hash of known text can, so the sweep plants one in each.
const keysHoldingCards = (count: number, seed: number): string[] => {
  let state = seed >>> 0;
  const next = (n: number) => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % n; };
  const hex = (length: number) => Array.from({ length }, () => next(16).toString(16)).join('');
  const card = () => {
    const body = `4${Array.from({ length: 14 }, () => next(10)).join('')}`;
    const sum = [...body].reverse().reduce((total, digit, index) => { let n = Number(digit); if (index % 2 === 0) { n *= 2; if (n > 9) n -= 9; } return total + n; }, 0);
    return `${body}${(10 - (sum % 10)) % 10}`;
  };
  return Array.from({ length: count }, () => { const at = next(46); return `${hex(at)}a${card()}b${hex(46 - at)}`; });
};
// Whether the card fence rewrites this key when it stands as free text.
const redactedAsText = (key: string): boolean => {
  const result = sanitise({ payload: { text: key }, destination: 'internal_context', canary_tokens: CANARIES, source_taint: null });
  return !result.ok || (result.payload as { text: string }).text !== key;
};

describe('which arguments are opaque ids', () => {
  it('derives the set from the schemas: strict id patterns only, never a field that can hold a sentence', () => {
    const fields = Object.entries(TOOL_ARG_SCHEMAS).flatMap(([tool, schema]) => opaqueIdFields(schema).map(path => `${tool}.${path}`)).sort();
    expect(fields).toEqual([
      'approve_shown.approval_id', 'cancel_task.job_id', 'check_task.job_id', 'connect_app.connector_id', 'end_run.timers[].at', 'end_run.until', 'forget_memory.claim_ids[]',
      'forget_memory.plan_id', 'log_meal.at', 'log_medication.at', 'log_workout.at', 'memory_files.new_path', 'memory_files.path', 'open_loop.due', 'propose_calendar_change.replaces',
      'propose_calendar_plan.blocks[].end', 'propose_calendar_plan.blocks[].start', 'propose_calendar_plan.replaces', 'propose_standing_grant.window.from', 'propose_standing_grant.window.to',
      'raise_approval.approval_id', 'read_drive.file_id', 'read_mail_attachment.part_id', 'remember.replaces_id', 'review_experiment.id', 'search_history.cursor', 'send_agent_mail.replaces',
      'send_email.replaces', 'send_message.idempotency_key', 'set_experiment.id', 'set_experiment.quest_id', 'set_proactivity.quiet_end', 'set_proactivity.quiet_start', 'set_quest.deadline',
      'set_quest.id', 'set_reminder.at', 'set_schedule_preference.time', 'set_standing_order.at', 'skills_disable.name', 'skills_install.name', 'skills_load.name', 'steer_task.job_id',
      'track_medication.times[]', 'track_responsibility.next_check_at', 'use_mac.session_id', 'write_skill.name',
    ]);
  });

  it('a pattern that admits spaces, any character or a negated class is free text', () => {
    for (const pattern of [/^[0-9a-f]{64}$/, /^job_[0-9a-f]{12}$/, /^[A-Za-z0-9_-]{10,128}$/, /^[0-9.]{1,64}$/, /^\d{1,16}:[\x21-\x7e]{1,240}$/]) expect(opaqueIdPattern(pattern)).toBe(true);
    for (const pattern of [/\S/, /^[^\r\n]*$/, /^[^\p{Cc}]+$/u, /^[\d*,/\- ]+$/, /^https?:\/\/[^\s]+$/, /^.{1,64}$/, /^\w+\s\w+$/, /[0-9a-f]{64}/, /^[0-9a-f]{64}\$/]) expect(opaqueIdPattern(pattern)).toBe(false);
  });

  it('keeps an id as written only where the original still matches its own pattern', () => {
    const schema = TOOL_ARG_SCHEMAS.send_message;
    expect(keepOpaqueIds(schema, args(KEY_WITH_CARD), args('[REDACTED]'))).toEqual(args(KEY_WITH_CARD));
    expect(keepOpaqueIds(schema, args('not-a-key'), args('[REDACTED]'))).toEqual(args('[REDACTED]'));
    expect(keepOpaqueIds(schema, args(KEY_WITH_CARD, CARD), args(KEY_WITH_CARD, '[REDACTED_CREDIT_CARD]'))).toEqual(args(KEY_WITH_CARD, '[REDACTED_CREDIT_CARD]'));
  });
});

for (const [path, send] of [['directly', direct], ['through use_tool', throughUseTool]] as const) {
  describe(`send_message ${path}`, () => {
    it('a key that holds a Luhn-valid digit run goes through unchanged, and the send is proposed', async () => {
      const { result, received } = await send(args(KEY_WITH_CARD));
      expect(result).toMatchObject({ ok: true });
      expect(received).toEqual([args(KEY_WITH_CARD)]);
    });

    it('a card number in the message text is still redacted', async () => {
      const { result, received } = await send(args(KEY_WITH_CARD, `Card ${CARD} for the booking.`));
      expect(result).toMatchObject({ ok: true });
      expect(received).toEqual([args(KEY_WITH_CARD, 'Card [REDACTED_CREDIT_CARD] for the booking.')]);
    });

    it('a canary inside a key still halts the call', async () => {
      const { result, received } = await send(args(`${CANARIES[0]}${'a'.repeat(48)}`));
      expect(result).toMatchObject({ ok: false });
      expect(received).toEqual([]);
    });
  });
}

describe('random keys', () => {
  it('500 seeded 64-hex keys that each hold a card number all reach the handler as written', async () => {
    const sample = keysHoldingCards(500, 2026_12_01);
    expect(sample.every(key => /^[0-9a-f]{64}$/.test(key) && redactedAsText(key))).toBe(true);
    for (const key of sample) {
      const { result, received } = await direct(args(key));
      expect([key, result.ok]).toEqual([key, true]);
      expect(received).toEqual([args(key)]);
    }
  });
});
