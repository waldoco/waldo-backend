import {
  TOOL_PERMISSIONS,
  buildSessionState,
  forgetMemoryArgsSchema,
  proposeCalendarPlanArgsSchema,
  queryPhoneCalendarArgsSchema,
  type ToolHandler,
  type ToolName,
  type TriggerType,
} from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { sanitise } from '../src/scribe/sanitiser';
import { toolArgZodValidateHook } from '../src/hooks/registry';

const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));
const context = (): ToolDispatcherContext => ({
  authenticatedUserId: 'user-1', trigger: 'user_message',
  session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1_700_000_000_000 }),
  hasApproval: () => true, sourceTaint: null, toolArgSourceTaint: null, sanitise, egressAllowlist: [],
});
const recording = (name: ToolName, schema: ToolHandler<unknown, unknown, ToolDispatcherContext>['schema'], seen: unknown[]): ToolHandler<unknown, unknown, ToolDispatcherContext> => ({
  name, description: name, schema, trigger_allowlist: allowlist(name), autonomy_gated: false,
  handle: async (args) => { seen.push(args); return { ok: true, data: { done: true }, source_taint: null }; },
});
const call = (name: ToolName, schema: ToolHandler<unknown, unknown, ToolDispatcherContext>['schema'], args: Record<string, unknown>) => {
  const seen: unknown[] = [];
  return dispatchTool({ id: 'c1', name, args }, context(), { handlers: [recording(name, schema, seen)] }).then((result) => ({ result, seen }));
};

// Staging traces: forget_memory.claim_ids, propose_calendar_plan.blocks and query_phone_calendar.date_range sent as their JSON text.
describe('an array or object argument sent as its JSON text', () => {
  it('reaches the handler as that value when the decoded call fits the schema', async () => {
    const range = { from: '2026-12-06T00:00:00+05:30', to: '2026-12-07T00:00:00+05:30' };
    const phone = await call('query_phone_calendar', queryPhoneCalendarArgsSchema, { date_range: JSON.stringify(range) });
    expect(phone.result).not.toMatchObject({ reason: 'invalid_args' });
    expect(phone.seen).toEqual([{ date_range: range }]);

    const forget = await toolArgZodValidateHook.handle({ event: 'PreToolUse', tool: 'forget_memory', args: { claim_ids: '["c12", 7]', scope_note: 'the old gym' } }, context());
    expect(forget).toEqual({ ok: true, payload: { event: 'PreToolUse', tool: 'forget_memory', args: { claim_ids: ['c12', 7], scope_note: 'the old gym' } } });
    expect(forgetMemoryArgsSchema.parse({ claim_ids: ['c12', 7], scope_note: 'the old gym' }).claim_ids).toEqual([12, 7]);

    const blocks = [{ title: 'Walk', start: '07:00', end: '07:30' }, { title: 'Write', start: '09:00', end: '11:00', block: 'deep_work' }];
    const plan = await call('propose_calendar_plan', proposeCalendarPlanArgsSchema, { day: '2026-12-08', blocks: JSON.stringify(blocks), reason: 'a lighter morning' });
    expect(plan.result).not.toMatchObject({ reason: 'invalid_args' });
    expect(plan.seen).toEqual([expect.objectContaining({ blocks })]);
  });

  it('fails as sent when the text is not JSON, or decodes to a call the schema still refuses', async () => {
    const notJson = await call('query_phone_calendar', queryPhoneCalendarArgsSchema, { date_range: 'tomorrow' });
    expect(notJson.seen).toEqual([]);
    expect(notJson.result).toMatchObject({ ok: false, reason: 'invalid_args' });
    expect(JSON.stringify(notJson.result)).toContain('date_range');

    const stillWrong = await call('query_phone_calendar', queryPhoneCalendarArgsSchema, { date_range: '{"from":"2026-12-07T00:00:00Z","to":"2026-12-06T00:00:00Z"}' });
    expect(stillWrong.seen).toEqual([]);
    expect(stillWrong.result).toMatchObject({ ok: false, reason: 'invalid_args' });

    const shortPlan = await call('propose_calendar_plan', proposeCalendarPlanArgsSchema, { day: '2026-12-08', blocks: '[{"title":"Walk","start":"07:00","end":"07:30"}]', reason: 'one block' });
    expect(shortPlan.seen).toEqual([]);
    expect(shortPlan.result).toMatchObject({ ok: false, reason: 'invalid_args' });
  });
});
