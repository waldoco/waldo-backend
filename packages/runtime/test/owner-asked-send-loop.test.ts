import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, type LLMToolCall } from '@waldo/contracts';
import { approvalDesk } from '../src/channels/approvals';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import type { GoogleClient } from '../src/connectors/google';
import { runToolLoop, type ToolLoopEvent } from '../src/conversation/tool-loop';
import { sanitise } from '../src/scribe/sanitiser';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { googleHandlers } from '../src/tools/live/google';
import { FIND_TOOLS, USE_TOOL, harnessToolLoader } from '../src/tools/loader';
import { OWNER_CHAT_RUN, WALDO_JOB_RUN } from './helpers/run-facts';

// ADR-0090 D2 through the tool path: an email the owner asked for in their own words, to the person they named, goes out
// with no card, called directly or through use_tool. The same email in a run no owner message started goes to their card,
// and one to an address the owner never named is refused back to the model.
const NOW = Date.UTC(2026, 11, 1, 9, 0);
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const PRIYA = 'priya@studio.example';
const EMAIL = { to: [PRIYA], subject: 'Thursday', body_markdown: 'Thursday at 3 works for me.' };

const world = (state: DurableObjectState) => {
  const emails: string[] = [], cards: string[] = [];
  let n = 0;
  const client = {
    account: { connection_id: 'local:owner@example.test', email: 'owner@example.test' },
    sendRaw: async (raw: string) => { emails.push(raw); return { message_id: `g${emails.length}` }; },
    findSentByMessageId: async (messageId: string) => ({ message_id: `g${emails.length}`, thread_id: 't', rfc822_message_id: messageId, label_ids: ['SENT'] }),
  } as unknown as GoogleClient;
  const desk = approvalDesk(state.storage.sql, {
    owner: 42, surface: 'whatsapp', autonomous: () => true, bindRecipients: () => true, google: async () => client, newId: () => String(++n), now: () => NOW, timezone: 'UTC', log: () => undefined,
    commit: work => state.storage.transactionSync(work), effects: ownerEffectLedger(state.storage, () => NOW),
    call: async (method, body) => { if (method === 'sendMessage') cards.push(String((body as { text?: string }).text)); return { messages: [{ id: `card-${cards.length}` }] }; },
  });
  const handlers = googleHandlers({ client: async () => client }, desk, { now: () => new Date(NOW), timezone: 'UTC' } as never);
  return { handlers, emails, cards };
};
const base = (): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: null, toolArgSourceTaint: null, sanitise, hasApproval: () => false,
  turnId: `turn-${crypto.randomUUID()}`, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: NOW }),
} as ToolDispatcherContext);
const ownerAsked = (words: string): ToolDispatcherContext => ({
  ...base(), runOrigin: 'owner', ownerInitiated: true, runTools: OWNER_CHAT_RUN, ownerMessage: { words, messageRef: 'wamid.owner', receivedAt: NOW, ownWordsOnly: true },
} as ToolDispatcherContext);
const waldoRun = (): ToolDispatcherContext => ({ ...base(), runOrigin: 'waldo', ownerInitiated: false, runTools: WALDO_JOB_RUN } as ToolDispatcherContext);

const send = async (handlers: ReturnType<typeof world>['handlers'], ctx: ToolDispatcherContext, viaUseTool: boolean, args: object = EMAIL): Promise<Record<string, unknown>> => {
  const events: ToolLoopEvent[] = [];
  const calls: LLMToolCall[][] = viaUseTool
    ? [[{ call_id: 'f', name: FIND_TOOLS, arguments: JSON.stringify({ names: ['send_email'] }) }],
      [{ call_id: 'u', name: USE_TOOL, arguments: JSON.stringify({ name: 'send_email', arguments: args }) }]]
    : [[{ call_id: 's', name: 'send_email', arguments: JSON.stringify(args) }]];
  let round = 0;
  await runToolLoop({ handlers, ctx, maxSteps: calls.length + 1, stableMenu: true, onTool: event => events.push(event),
    ...(viaUseTool ? { loader: harnessToolLoader } : {}),
    step: async () => { const next = calls[round++]; return next ? { text: '', tool_calls: next } : { text: 'done' }; } });
  return JSON.parse(events.at(-1)!.output.split('\n[')[0]!) as Record<string, unknown>;
};
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`${name}-${crypto.randomUUID()}`)), (_instance, state) => work(state));

describe('an email the owner asked for, to the person they named, goes out with no card', () => {
  for (const viaUseTool of [false, true]) {
    const path = viaUseTool ? 'through use_tool' : 'directly';
    it(`${path}: the owner named Priya's address, so the email is sent and no card goes out`, () => inDo(`asked-${path}`, async state => {
      const w = world(state);
      const result = await send(w.handlers, ownerAsked(`Email ${PRIYA} that Thursday at 3 works for me`), viaUseTool);
      expect(result).toMatchObject({ ok: true, data: { sent: true } });
      expect([w.emails.length, w.cards]).toEqual([1, []]);
    }));

    it(`${path}: the same email in a run Waldo started goes to the owner's card and is not sent`, () => inDo(`waldo-${path}`, async state => {
      const w = world(state);
      const result = await send(w.handlers, waldoRun(), viaUseTool);
      expect(result).toMatchObject({ ok: true, data: { sent: false } });
      expect([w.emails, w.cards.length]).toEqual([[], 1]);
    }));
  }

  it('an address the owner never named is refused back to the model; nothing is sent or carded', () => inDo('asked-unnamed', async state => {
    const w = world(state);
    const result = await send(w.handlers, ownerAsked('Tell the studio Thursday at 3 works for me'), false);
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain(PRIYA);
    expect([w.emails, w.cards]).toEqual([[], []]);
  }));
});

// A health item to another person goes as any other send does: on the owner's own word it goes with no card, and from a run
// Waldo started it waits on the owner's card, which shows the exact words. Nothing health-specific decides either.
describe('the owner\'s sleep to their trainer', () => {
  const SLEEP = { to: [PRIYA], subject: 'Last night', body_markdown: 'Last night I slept 6 h 40 min, with HRV 48 ms and a resting heart rate of 52 bpm.' };
  it('the owner asked: the email with the figures is sent, and no card goes out', () => inDo('sleep-asked', async state => {
    const w = world(state);
    const result = await send(w.handlers, ownerAsked(`Email my sleep from last night to ${PRIYA}`), false, SLEEP);
    expect(result).toMatchObject({ ok: true, data: { sent: true } });
    expect(w.cards).toEqual([]);
    expect(w.emails).toHaveLength(1);
    expect(atob(w.emails[0]!.replace(/-/g, '+').replace(/_/g, '/'))).toContain('HRV 48 ms');
  }));
  it('Waldo started it: the same email waits on the owner\'s card, which carries the figures', () => inDo('sleep-waldo', async state => {
    const w = world(state);
    const result = await send(w.handlers, waldoRun(), false, SLEEP);
    expect(result).toMatchObject({ ok: true, data: { sent: false } });
    expect(w.emails).toEqual([]);
    expect(w.cards).toHaveLength(1);
    expect(w.cards[0]).toContain('HRV 48 ms');
  }));
});
