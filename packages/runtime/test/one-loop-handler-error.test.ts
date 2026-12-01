import { TOOL_PERMISSIONS, buildSessionState, getCrsArgsSchema, type ToolHandler, type TriggerType } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { sanitise } from '../src/scribe/sanitiser';

const canary = '7777777777777777';
const allow = (Object.keys(TOOL_PERMISSIONS) as TriggerType[]).filter(t => TOOL_PERMISSIONS[t].includes('get_crs'));
const ctx: ToolDispatcherContext = {
  authenticatedUserId: 'user-1', trigger: 'brief',
  session: buildSessionState({ trigger: 'brief', canary_tokens: [canary, '8888888888888888', '9999999999999999'], started_at: 1_700_000_000_000 }),
  hasApproval: () => true, sourceTaint: null, toolArgSourceTaint: null, sanitise, egressAllowlist: [],
};
const throwing = (message: string): ToolHandler<{ range_days: number }, unknown, ToolDispatcherContext> => ({
  name: 'get_crs', description: 'd', schema: getCrsArgsSchema, trigger_allowlist: allow, autonomy_gated: false,
  handle: async () => { throw new Error(message); },
});
const errorOf = async (message: string, show: boolean) => {
  const result = await dispatchTool({ id: 'c', name: 'get_crs', args: { range_days: 1 } }, ctx, { handlers: [throwing(message)], showHandlerErrors: show });
  expect(result.ok).toBe(false);
  return JSON.stringify(result);
};

describe('ONE_LOOP: a thrown handler error reaches the model', () => {
  it('shows the real message under the switch', async () => {
    expect(await errorOf('calendar 404: event not found', true)).toContain('calendar 404: event not found');
  });
  it('keeps the generic cause with the switch off', async () => {
    expect(await errorOf('calendar 404: event not found', false)).not.toContain('event not found');
  });
  it('never shows a canary the message carries', async () => {
    expect(await errorOf(`upstream echoed ${canary}`, true)).not.toContain(canary);
  });
  it('never shows a credential the message carries', async () => {
    const shown = await errorOf('401 for https://api.example.com/v1?access_token=sk-live-abcdefghijklmnop1234 with Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456', true);
    expect(shown).not.toContain('sk-live-abcdefghijklmnop1234');
    expect(shown).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  });
  it('cuts a long message', async () => {
    const shown = await errorOf('x'.repeat(5_000), true);
    expect(shown.match(/x+/)![0].length).toBeLessThanOrEqual(500);
  });
});
