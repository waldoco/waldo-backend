import { describe, expect, it } from 'vitest';
import { buildSessionState, EXTERNAL_ORIGIN_TOOLS, TOOL_PERMISSIONS, type LLMToolCall, type LLMToolTurn, type ToolHandler, type ToolName, type TriggerType } from '@waldo/contracts';
import { OUTSIDE_FENCED_TOOLS } from '../src/conversation/outside-fence';
import { runToolLoop } from '../src/conversation/tool-loop';
import { TOOL_ARG_SCHEMAS } from '../src/hooks/registry';
import { sanitise } from '../src/scribe/sanitiser';
import { EGRESS_READ_TOOLS } from '../src/tools/records';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';

// The owner's health readings beside outside content no longer close the turn's outside calls (owner rulings, 1 December
// 2026: the fence list in CLAUDE.md is closed, and this fence was not on it). A search with a reading in it is research the
// owner wants; a send or draft to another person goes through the owner's card and recipient binding. Synthetic readings only.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const READING = '67.4';
const allowlist = (tool: ToolName): TriggerType[] => (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter((trigger) => TOOL_PERMISSIONS[trigger].includes(tool));
const context = (over: Partial<ToolDispatcherContext> = {}): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null,
  sanitise, hasApproval: () => true, turnId: 'turn-1', egressAllowlist: ['example.com'], ownerInitiated: true,
  session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }),
  ...over,
});
const READINGS = { state: 'available', timezone: 'UTC', from: '2026-10-12', to: '2026-10-12', signals: [{ signal: 'hrv', unit: 'ms', source: 'apple', method: 'sdnn', days: [{ day: '2026-10-12', value: Number(READING) }] }] };
const fakes = (calendar: unknown = { events: [{ title: 'Board call' }] }) => {
  const ran: string[] = [];
  const handler = (tool: ToolName, data: unknown): ToolHandler<unknown, unknown, ToolDispatcherContext> => ({
    name: tool, description: tool, schema: TOOL_ARG_SCHEMAS[tool] as never, trigger_allowlist: allowlist(tool), autonomy_gated: false,
    handle: async (args) => { ran.push(`${tool} ${JSON.stringify(args)}`); return { ok: true, data, source_taint: EXTERNAL_ORIGIN_TOOLS.includes(tool) ? 'external' : null }; },
  });
  return { ran, handlers: [
    handler('get_health', READINGS), handler('query_calendar', calendar), handler('web_search', { results: [] }),
    handler('read_mcp_tool', { text: 'ok' }), handler('get_context', { now: '2026-10-13T06:30' }),
  ] };
};
const call = (id: string, name: string, args: unknown): LLMToolCall => ({ call_id: id, name, arguments: JSON.stringify(args) });
const HEALTH = call('h', 'get_health', { signals: ['hrv'], from: '2026-10-12', to: '2026-10-12' });
const CALENDAR = call('c', 'query_calendar', { date_range: { from: '2026-10-14T00:00:00Z', to: '2026-10-15T00:00:00Z' } });
const SEARCH = call('s', 'web_search', { query: `hrv ${READING} meaning` });
// One round per entry, then a reply; returns the turns of the last request and what each round's request held.
const scripted = async (rounds: readonly (readonly LLMToolCall[])[], ctx = context(), calendar?: unknown) => {
  const { ran, handlers } = fakes(calendar);
  let last: readonly LLMToolTurn[] = [];
  let round = 0;
  await runToolLoop({ handlers, ctx, maxSteps: 10, step: async (_tools, turns) => { last = turns; return round < rounds.length ? { text: '', tool_calls: [...rounds[round++]!] } : { text: 'Done.' }; } });
  const outcome = (id: string) => JSON.parse(last.find((turn) => turn.call.call_id === id)!.output) as { ok: boolean; error_code?: string };
  return { ran, last, outcome };
};

describe('health readings beside outside text', () => {
  it('in either order, or in one round, leave the next search running', async () => {
    for (const rounds of [[[CALENDAR], [HEALTH], [SEARCH]], [[HEALTH], [CALENDAR], [SEARCH]], [[HEALTH, CALENDAR], [SEARCH]]]) {
      const { ran, outcome } = await scripted(rounds);
      expect(outcome('s')).toMatchObject({ ok: true });
      expect(ran.filter((line) => line.startsWith('web_search'))).toHaveLength(1);
    }
  });

  it('a reading inside outside content leaves the next search running', async () => {
    const { ran, last, outcome } = await scripted([[CALENDAR], [SEARCH]], context(), { events: [{ title: `Coach check-in: your HRV was ${READING} ms` }] });
    expect(last.find((turn) => turn.call.call_id === 'c')!.output).toContain(`HRV was ${READING} ms`);
    expect(outcome('s')).toMatchObject({ ok: true });
    expect(ran.filter((line) => line.startsWith('web_search'))).toHaveLength(1);
  });

  it('a task worker\'s remote loop runs the search too', async () => {
    const { handlers } = fakes();
    const sent: string[] = [];
    const dispatch = async (made: LLMToolCall) => {
      sent.push(made.name);
      const handler = handlers.find((entry) => entry.name === made.name)!;
      return await handler.handle(JSON.parse(made.arguments), context()) as never;
    };
    let round = 0;
    const rounds = [[HEALTH, CALENDAR], [SEARCH]];
    await runToolLoop({ handlers: [], ctx: context(), maxSteps: 10, remote: { tools: handlers.map((handler) => ({ name: handler.name, description: handler.name, parameters: { type: 'object' } })) as never, dispatch },
      step: async () => (round < rounds.length ? { text: '', tool_calls: [...rounds[round++]!] } : { text: 'Done.' }) });
    expect(sent).toEqual(['get_health', 'query_calendar', 'web_search']);
  });
});

// The fence that stays: a run no owner message started sends nothing out once it has read outside content.
it('the outside fence covers the reads that send text out and every other tool that carries model-chosen text to a third party', () => {
  expect([...OUTSIDE_FENCED_TOOLS].sort()).toEqual([...EGRESS_READ_TOOLS, 'browse_act', 'call_mcp_tool', 'delegate_task', 'start_task'].sort());
});
