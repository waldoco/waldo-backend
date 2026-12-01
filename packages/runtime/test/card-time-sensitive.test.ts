import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState } from '@waldo/contracts';
import { approvalDesk } from '../src/channels/approvals';
import { appCaller } from '../src/channels/surfaces/app';
import { runToolLoop, toolDefinitions } from '../src/conversation/tool-loop';
import { getContextHandler } from '../src/tools/live/get-context';
import { sendMessageHandler } from '../src/tools/live/messaging';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { resolveRunLoopAdapters } from '../src/llm/run-loop-adapters';

// Whether a card loses its use when decided late is the model's call, said on the proposing call; the card and the app carry it,
// and it is never part of what the owner approves. Synthetic cards and words only.
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const adapters = resolveRunLoopAdapters({ WALDO_ENV: 'local' });
const ctx = (): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null, hasApproval: () => true,
  sanitise: adapters.safety.sanitise, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: Date.now() }),
});
const sendArgs = (key: string, flag?: boolean) => JSON.stringify({ channel: 'whatsapp', content: 'Running ten minutes late.', idempotency_key: key.repeat(64), ...(flag === undefined ? {} : { time_sensitive: flag }) });

describe('a time-sensitive card', () => {
  it('is offered on proposing tools only', () => {
    const tools = toolDefinitions([sendMessageHandler({} as never), getContextHandler({ timezone: 'UTC', now: () => new Date() })] as never);
    expect(Object.keys((tools[0]!.parameters as { properties: object }).properties)).toContain('time_sensitive');
    expect(Object.keys((tools[1]!.parameters as { properties: object }).properties)).not.toContain('time_sensitive');
  });

  it('is marked when the model says so, shown to the app, and kept out of the approved message', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`time-sensitive-${crypto.randomUUID()}`)), async (_instance, state) => {
      let n = 0;
      const desk = approvalDesk(state.storage.sql, { owner: 7_000_000_000_005, surface: 'app', call: appCaller(), newId: () => `ts${++n}`, now: () => Date.now(), timezone: 'UTC', log: () => {}, google: async () => null });
      const calls = [[{ call_id: 'c1', name: 'send_message', arguments: sendArgs('a', true) }], [{ call_id: 'c2', name: 'send_message', arguments: sendArgs('b') }], [{ call_id: 'c3', name: 'send_message', arguments: sendArgs('c', false) }]];
      let step = 0;
      await runToolLoop({ handlers: [sendMessageHandler(desk)] as never, ctx: ctx(), maxSteps: 6, step: async tools => { const next = tools ? calls[step++] : undefined; return next ? { text: '', tool_calls: [...next] } : { text: 'done.' }; } });
      const cards = await desk.approvals(Date.now(), {});
      const flag = (content: string) => cards.find(card => card.payload_digest && state.storage.sql.exec<{ payload_json: string }>('SELECT payload_json FROM ledger WHERE id = ?', card.approval_id).one().payload_json.includes(content))?.time_sensitive;
      expect([flag('"' + 'a'.repeat(64)), flag('"' + 'b'.repeat(64)), flag('"' + 'c'.repeat(64))]).toEqual([true, undefined, undefined]);
      const payloads = state.storage.sql.exec<{ payload_json: string }>('SELECT payload_json FROM ledger ORDER BY created_at, id').toArray().map(row => row.payload_json);
      expect(payloads).toHaveLength(3);
      for (const payload of payloads) expect(payload).not.toContain('time_sensitive');
    });
  });
});
