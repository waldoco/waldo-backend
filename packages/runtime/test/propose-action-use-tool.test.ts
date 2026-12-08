import { buildSessionState, type ProposeActionArgs } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { proposeActionHandler, type TaintedActionDesk } from '../src/tools/live/propose-action';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { sanitise } from '../src/scribe/sanitiser';
import { OWNER_CHAT_RUN } from './helpers/run-facts';

const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const context = (): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null,
  sanitise, hasApproval: () => true, turnId: 'turn-1',
  session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }), runTools: OWNER_CHAT_RUN,
});
const cards: { tool: string; args: unknown }[] = [];
const desk: TaintedActionDesk = { proposeTaintedAction: async (proposal) => { cards.push({ tool: proposal.tool, args: proposal.args }); return `pa${cards.length}`; } };
const handler = proposeActionHandler(desk, { replayable: () => true, raisesOwnCard: (tool) => tool === 'propose_calendar_change' });
const propose = (args: ProposeActionArgs) => handler.handle(args, context());
const artifact = { name: 'Week plan', kind: 'document', body_markdown: 'Mornings for writing.' };
const move = { action: 'move', event_id: 'ev1', title: 'Board call', start: '2026-12-08T15:00:00+05:30', end: '2026-12-08T16:00:00+05:30', reason: 'Clashes with the school run.' };

// Staging, 6 Dec: a run loaded propose_calendar_change with find_tools, then proposed it wrapped in use_tool five times and
// bare five times; it never called it, because nothing said how to reach a tool outside its function list.
describe('propose_action and the tool loader', () => {
  it('a use_tool call put on a card is the call to the tool it names', async () => {
    cards.length = 0;
    const result = await propose({ tool: 'use_tool', args: { name: 'create_artifact', arguments: artifact }, reasoning: 'The owner should see the plan first.' });
    expect(result).toMatchObject({ ok: true, data: { tool: 'create_artifact', executed: false } });
    expect(cards).toEqual([{ tool: 'create_artifact', args: artifact }]);
  });

  it('a tool that makes its own card is not wrapped: the answer names the call that reaches it, through use_tool', async () => {
    cards.length = 0;
    for (const args of [{ tool: 'propose_calendar_change', args: move, reasoning: 'r' }, { tool: 'use_tool', args: { name: 'propose_calendar_change', arguments: move }, reasoning: 'r' }]) {
      const result = await propose(args);
      expect(result).toMatchObject({ ok: false, code: 'rejected' });
      const error = (result as { error: string }).error;
      expect(error).toContain('use_tool with name "propose_calendar_change" and these arguments as arguments');
      expect(error).toContain('its own card');
    }
    expect(cards).toEqual([]);
  });

  it('a use_tool call without a tool name is refused as before', async () => {
    const result = await propose({ tool: 'use_tool', args: { arguments: artifact }, reasoning: 'r' });
    expect(result).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});
