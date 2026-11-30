// A send, invite or message to another person that Waldo starts in a run the owner did not ask for goes to the owner's card,
// even to someone the owner already knows. Work the owner asked for in their own message stays card-free, and so does
// anything that reaches only the owner. Through the real owner responder: the model's calls are scripted; the desk, the
// send tool, the tool loader and the host's context are real.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { approvalDesk } from '../src/channels/approvals';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import { createOwnerResponder } from '../src/channels/owner-turn';
import { reminderBook, reminderHandlers } from '../src/channels/reminders';
import { appApprovalLink } from '../src/channels/surfaces/app';
import type { GoogleClient } from '../src/connectors/google';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { googleHandlers } from '../src/tools/live/google';
import { ensureSchema } from '../src/tracer/schema';
import { USE_TOOL } from '../src/tools/loader';
import { ownerTyped } from './helpers/owner-typed';

const NOW = Date.UTC(2026, 10, 30, 9, 0, 0);
const OWNER = 447700900123;
const BOB = 'bob@example.test';
const clock = { timezone: 'UTC', now: () => new Date(NOW) };
const timer = async <T,>(_hop: string, work: () => Promise<T>) => work();

type Call = Readonly<{ name: string; arguments: string }>;
const world = (state: DurableObjectState) => {
  ensureSchema(state.storage);
  const { sql } = state.storage;
  const cards: string[] = [], emails: string[] = [], calls: Call[] = [];
  let n = 0, ref = 0;
  const client = {
    account: { connection_id: 'local:owner@example.test', email: 'owner@example.test' },
    sendRaw: async (raw: string) => { emails.push(raw); return { message_id: `g${emails.length}` }; },
    findSentByMessageId: async (messageId: string) => ({ message_id: 'g1', thread_id: 't', rfc822_message_id: messageId, label_ids: ['SENT'] }),
  } as unknown as GoogleClient;
  const effects = ownerEffectLedger(state.storage, () => NOW);
  // Every rule that lets a send run with no card is on, and Bob is someone the owner already knows: only who started the run
  // can decide the card.
  const desk = approvalDesk(sql, {
    owner: OWNER, surface: 'whatsapp', appIdentity: () => true, appLink: appApprovalLink,
    autonomous: () => true, ownerTurns: () => true, knownParty: async () => true, ownerMessageAt: () => NOW + 30_000,
    call: async (method: string) => {
      if (method !== 'sendMessage') return true;
      ref += 1; cards.push(`card-${ref}`);
      return { messages: [{ id: `whatsapp.card-${ref}` }] };
    },
    google: async () => client, newId: () => `${++n}`, now: () => NOW, timezone: 'UTC', log: () => undefined,
    commit: work => state.storage.transactionSync(work), effects,
  } as Parameters<typeof approvalDesk>[1]);
  const reminders = reminderBook(sql, new Scheduler(sql, state.storage, productionDeps()), clock, () => `rem-${++n}`);
  const gateway: LLMGatewayAdapter = { async complete(request) {
    const reply = (text: string, call?: Call) => ({ ok: true as const, data: { model: request.request.model, text, ...(call ? { tool_calls: [{ call_id: `c${n++}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply('{}');
    const next = calls.shift();
    return next ? reply('', next) : reply('Done.');
  } };
  const handlers = [...googleHandlers({ client: async () => client }, desk, clock, undefined, effects), ...reminderHandlers(reminders)];
  const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture', toolLoader: 'harness' } as never];
  args[4] = clock; args[5] = handlers as never; args[10] = gateway;
  const responder = createOwnerResponder(...args);
  const ledger = () => sql.exec<{ kind: string; status: string }>('SELECT kind, status FROM ledger').toArray();
  // A run Waldo starts on its own, as a loop run does: no owner message, Waldo-first.
  const loopRun = (said: string) => responder.prompt(`loop_${crypto.randomUUID().slice(0, 12)}`, 'owner', said, timer, 'whatsapp',
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true);
  const ownerTurn = (text: string) => responder.respond(ownerTyped({ traceId: `owner-${crypto.randomUUID()}`, conversationRef: 'owner', surface: 'whatsapp', text,
    messageRef: { id: `wamid.${crypto.randomUUID()}`, conversationRef: 'owner' } }), timer);
  return { calls, cards, emails, ledger, loopRun, ownerTurn, reminders: () => reminders.list() };
};
const owner = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`${name}-${crypto.randomUUID()}`)), async (_instance, state) => {
    try { await work(state); } finally { await state.storage.deleteAlarm(); }
  });
const sendToBob = { to: [BOB], subject: 'Deck', body_markdown: 'Did the deck go out?' };
const sendEmail: Call = { name: 'send_email', arguments: JSON.stringify(sendToBob) };

describe('a send Waldo starts to another person', () => {
  it('a loop run\'s send_email to a contact the owner knows is a card, and nothing goes out', () => owner('loop-send', async state => {
    const w = world(state);
    w.calls.push(sendEmail);
    await w.loopRun('Check whether Bob sent the deck.');
    expect(w.emails).toEqual([]);
    expect(w.cards).toHaveLength(1);
    expect(w.ledger()).toEqual([{ kind: 'email_send', status: 'open' }]);
  }));

  it('the same send through use_tool is a card too', () => owner('loop-send-use-tool', async state => {
    const w = world(state);
    w.calls.push({ name: USE_TOOL, arguments: JSON.stringify({ name: 'send_email', arguments: sendToBob }) });
    await w.loopRun('Check whether Bob sent the deck.');
    expect(w.emails).toEqual([]);
    expect(w.cards).toHaveLength(1);
    expect(w.ledger()).toEqual([{ kind: 'email_send', status: 'open' }]);
  }));

  it('a reminder a loop run sets for the owner reaches only the owner: no card', () => owner('loop-reminder', async state => {
    const w = world(state);
    w.calls.push({ name: 'set_reminder', arguments: JSON.stringify({ note: 'Ask Bob about the deck', at: '2026-11-30T10:00' }) });
    await w.loopRun('Check whether Bob sent the deck.');
    expect(w.cards).toEqual([]);
    expect(w.ledger()).toEqual([]);
    expect(w.reminders()).toHaveLength(1);
  }));
});

describe('a send the owner asked for', () => {
  it('the owner\'s own message naming Bob sends to Bob with no card', () => owner('owner-send', async state => {
    const w = world(state);
    w.calls.push(sendEmail);
    await w.ownerTurn(`Email ${BOB} and ask whether the deck went out.`);
    expect(w.cards).toEqual([]);
    expect(w.emails).toHaveLength(1);
    expect(w.ledger()).toEqual([{ kind: 'email_send', status: 'done' }]);
  }));

  it('after the owner has spoken, the next run Waldo starts on its own cards its send again', () => owner('owner-then-loop', async state => {
    const w = world(state);
    w.calls.push(sendEmail);
    await w.ownerTurn(`Email ${BOB} and ask whether the deck went out.`);
    w.calls.push(sendEmail);
    await w.loopRun('Check whether Bob answered about the deck.');
    expect(w.emails).toHaveLength(1);
    expect(w.cards).toHaveLength(1);
  }));
});
