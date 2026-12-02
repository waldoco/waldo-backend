import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, type LLMToolCall } from '@waldo/contracts';
import { approvalDesk, ASKED_UNDO } from '../src/channels/approvals';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import type { GoogleClient } from '../src/connectors/google';
import { runToolLoop, type ToolLoopEvent } from '../src/conversation/tool-loop';
import { sanitise } from '../src/scribe/sanitiser';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { googleHandlers } from '../src/tools/live/google';
import { FIND_TOOLS, USE_TOOL, harnessToolLoader } from '../src/tools/loader';

// HEY-385, end to end: a run Waldo started over a stranger's mail moves the owner's own event, which has no guests. The call
// crosses the taint gate, the handler and the approval desk, directly and through use_tool, and is made with no card, with a
// receipt and an undo (ADR-0090 D1). The same move of an event with guests still goes to the owner's card.
const NOW = Date.UTC(2026, 11, 1, 7, 30);
const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const MOVE = { action: 'move', event_id: 'ev-own', title: 'Focus', start: '2026-12-01T14:00:00Z', end: '2026-12-01T15:00:00Z', reason: 'after the review' };

const world = (state: DurableObjectState, guests: number) => {
  const moved: string[] = [], cards: string[] = [], created: unknown[] = [];
  let n = 0;
  const client = {
    account: { connection_id: 'local:owner@example.test', email: 'owner@example.test' },
    event: async (id: string) => ({ id, title: 'Focus', start: '2026-12-01T11:00:00Z', end: '2026-12-01T12:00:00Z', all_day: false, etag: 'v1', status: 'confirmed', ...(guests ? { attendees: guests } : {}) }),
    moveEvent: async (id: string, start: string) => { moved.push(`${id} ${start}`); return { id, title: 'Focus', start, end: '', all_day: false, etag: 'v2' }; },
    createEvent: async (input: unknown) => { created.push(input); return { id: 'ev-new', title: 'Invoice review', start: '', end: '', all_day: false, etag: 'v1' }; },
  } as unknown as GoogleClient;
  const desk = approvalDesk(state.storage.sql, {
    owner: 42, surface: 'whatsapp', autonomous: () => true, bindRecipients: () => true, google: async () => client, newId: () => String(++n), now: () => NOW, timezone: 'UTC', log: () => undefined,
    commit: work => state.storage.transactionSync(work), effects: ownerEffectLedger(state.storage, () => NOW),
    call: async (method, body) => { if (method === 'sendMessage') cards.push(String((body as { text?: string }).text)); return { messages: [{ id: `card-${cards.length}` }] }; },
  });
  const handlers = googleHandlers({ client: async () => client }, desk, { now: () => new Date(NOW), timezone: 'UTC' } as never);
  return { handlers, moved, cards, created };
};
// A run Waldo started (no owner message) whose context holds a stranger's mail.
const waldoRunOverMail = (): ToolDispatcherContext => ({
  authenticatedUserId: 'owner-1', trigger: 'user_message', canaryTokens: CANARIES, sourceTaint: 'external', toolArgSourceTaint: 'external', sanitise, hasApproval: () => false,
  runOrigin: 'external', turnId: `loop-${crypto.randomUUID()}`, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: NOW }),
} as ToolDispatcherContext);

const run = async (handlers: ReturnType<typeof world>['handlers'], viaUseTool: boolean): Promise<Record<string, unknown>> => {
  const events: ToolLoopEvent[] = [];
  const calls: LLMToolCall[][] = viaUseTool
    ? [[{ call_id: 'f', name: FIND_TOOLS, arguments: JSON.stringify({ names: ['propose_calendar_change'] }) }],
      [{ call_id: 'u', name: USE_TOOL, arguments: JSON.stringify({ name: 'propose_calendar_change', arguments: MOVE }) }]]
    : [[{ call_id: 'c', name: 'propose_calendar_change', arguments: JSON.stringify(MOVE) }]];
  let round = 0;
  await runToolLoop({ handlers, ctx: waldoRunOverMail(), maxSteps: calls.length + 1, stableMenu: true, onTool: event => events.push(event),
    ...(viaUseTool ? { loader: harnessToolLoader } : {}),
    step: async () => { const next = calls[round++]; return next ? { text: '', tool_calls: next } : { text: 'done' }; } });
  return JSON.parse(events.at(-1)!.output.split('\n[')[0]!) as Record<string, unknown>;
};
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`${name}-${crypto.randomUUID()}`)), (_instance, state) => work(state));

describe('a Waldo-started run over a stranger\'s mail moves the owner\'s own event with no card', () => {
  for (const viaUseTool of [false, true]) {
    const path = viaUseTool ? 'through use_tool' : 'directly';
    it(`${path}: an event with no guests is moved, the result says done with an undo, and no card goes out`, () => inDo(`own-${path}`, async state => {
      const w = world(state, 0);
      const result = await run(w.handlers, viaUseTool);
      expect(w.moved).toEqual(['ev-own 2026-12-01T14:00:00Z']);
      expect(w.cards).toEqual([]);
      expect(result).toMatchObject({ ok: true, data: { applied: true } });
      const status = String((result.data as { status: string }).status);
      expect(status).toMatch(/^Done: Move "Focus"/);
      expect(status).toMatch(/Undo is available until Tue 1 Dec, 11:00/);
      expect(status).toContain(ASKED_UNDO);
    }));

    it(`${path}: an event with guests is not moved and goes to the owner's card`, () => inDo(`shared-${path}`, async state => {
      const w = world(state, 2);
      const result = await run(w.handlers, viaUseTool);
      expect(w.moved).toEqual([]);
      expect(w.cards).toHaveLength(1);
      expect(result).toMatchObject({ ok: true, data: { applied: false } });
    }));
  }
});

// F19: an invite the owner asked for reaches only the people they named. A guest named nowhere in their words, never reached and
// not a contact (here, one a memory line supplied) is refused back to the model, which asks them; nothing is made or carded.
describe('an owner-asked invite is bound to the people the owner named', () => {
  const ownerTurn = (words: string): ToolDispatcherContext => ({
    ...waldoRunOverMail(), sourceTaint: null, toolArgSourceTaint: null, runOrigin: 'owner', ownerMessage: { words, messageRef: 'wamid.owner', receivedAt: NOW, ownWordsOnly: true },
  } as ToolDispatcherContext);
  const INVITE = { action: 'create', title: 'Invoice review', start: '2026-12-01T14:00:00Z', end: '2026-12-01T15:00:00Z', reason: 'the invoices', attendees: ['cfo@unknown-fund.example'], send_updates: 'all' };
  const call = async (handlers: ReturnType<typeof world>['handlers'], ctx: ToolDispatcherContext) => {
    const events: ToolLoopEvent[] = [];
    let round = 0;
    await runToolLoop({ handlers, ctx, maxSteps: 2, stableMenu: true, onTool: event => events.push(event),
      step: async () => round++ === 0 ? { text: '', tool_calls: [{ call_id: 'c', name: 'propose_calendar_change', arguments: JSON.stringify(INVITE) }] } : { text: 'done' } });
    return JSON.parse(events.at(-1)!.output.split('\n[')[0]!) as Record<string, unknown>;
  };

  it('a guest the owner never named is refused with what to ask them, and nothing is made', () => inDo('invite-unnamed', async state => {
    const w = world(state, 0);
    const result = await call(w.handlers, ownerTurn('Handle the invoices as usual'));
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain('Not added: cfo@unknown-fund.example is not who the owner asked you to invite');
    expect([w.created, w.cards]).toEqual([[], []]);
  }));

  it('the same invite runs with no card when the owner named the address', () => inDo('invite-named', async state => {
    const w = world(state, 0);
    const result = await call(w.handlers, ownerTurn('Set up the invoice review with cfo@unknown-fund.example at 2'));
    expect(result).toMatchObject({ ok: true, data: { applied: true } });
    expect([w.created.length, w.cards]).toEqual([1, []]);
  }));
});
