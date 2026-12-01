import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { agentMailIntact, type AgentMailDeskDep } from '../src/channels/agent-mail/send';
import { appApprovalListV1Schema } from '../../contracts/src/app/approvals';
import { APP_CONTRACT_HEADER } from '../../contracts/src/app/core';
import { appApprovalsRequest } from '../src/channels/app-approvals';
import { approvalDesk, PROPOSAL_TTL_MS } from '../src/channels/approvals';
import { approvalHandlers } from '../src/tools/live/raise-approval';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import { appApprovalLink, appCaller } from '../src/channels/surfaces/app';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';
import { agentMailProposal } from './fixtures/agent-mail-send';

// An approved send waits out the hold before it goes: nothing reaches the provider at approval, the wake sends it once, and an
// undo before then stops it for good. Synthetic cards, recipients and words only.
const NOW = Date.UTC(2026, 9, 10, 9, 0, 0);
const HOLD = 10_000;

const deskIn = (state: DurableObjectState, options: Readonly<{ hold?: number; agentMail?: AgentMailDeskDep; connected?: () => boolean; surface?: 'app' | 'telegram' }> = {}) => {
  let now = NOW, n = 0;
  const sends: string[] = [], wakes: number[] = [], chat: { method: string; body: Record<string, unknown> }[] = [];
  const store = inboxStore(state.storage.sql, () => now);
  const desk = approvalDesk(state.storage.sql, { owner: options.surface === 'telegram' ? 42 : 7_000_000_000_001, surface: options.surface ?? 'app',
    call: options.surface === 'telegram' ? async (method, body) => { chat.push({ method, body: body as Record<string, unknown> }); return method === 'sendMessage' ? { message_id: chat.length, chat: { id: 42 } } : true; } : appCaller(), appLink: appApprovalLink, newId: () => `hold${++n}`, now: () => now,
    timezone: 'UTC', log: () => {}, google: async () => null, effects: ownerEffectLedger(state.storage, () => now), commit: work => state.storage.transactionSync(work),
    inbox: () => store, holdMs: () => options.hold ?? HOLD, holdBy: at => { wakes.push(at); },
    sendMessage: async proposal => { sends.push(proposal.content); return { provider_id: `wamid.${sends.length}` }; },
    ...(options.connected ? { canSendMessage: () => options.connected!() } : {}), ...(options.agentMail ? { agentMail: options.agentMail } : {}) });
  const status = (id: string) => state.storage.sql.exec<{ status: string }>('SELECT status FROM ledger WHERE id = ?', id).one().status;
  const facts = () => loopInboxPort(store).since(null, 50).facts.map(fact => fact.summary);
  return { desk, sends, wakes, chat, status, facts, at: (ms: number) => { now = ms; } };
};
const message = (key: string, content = 'Running late.') => ({ channel: 'whatsapp' as const, content, idempotency_key: key.repeat(64) });
const owner = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`${name}-${crypto.randomUUID()}`)), (_instance, state) => work(state));

describe('the undo-send hold', () => {
  it('with no hold, an approved send goes at once, as before', async () => {
    await owner('hold-off', async state => {
      const h = deskIn(state, { hold: 0 });
      const id = await h.desk.proposeSendMessage(message('a'));
      expect((await h.desk.decide(id, 'a', 'test')).toast).toBe('Sent');
      expect([h.sends, h.status(id), h.wakes]).toEqual([['Running late.'], 'done', []]);
    });
  });

  it('holds an approved send, shows it as sending with its undo time, and the wake sends it once', async () => {
    await owner('hold-release', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('b'));
      const out = await h.desk.decide(id, 'a', 'test');
      expect(out.toast).toBe('Sending');
      expect(out.message).toMatch(/undo/i);
      expect([h.sends, h.status(id), h.wakes]).toEqual([[], 'held', [NOW + HOLD]]);
      const [item] = await h.desk.approvals(NOW, { id });
      expect([item!.state, item!.actions, item!.undo_until]).toEqual(['sending', ['undo'], NOW + HOLD]);
      // Asked again while it waits, it says it is going out and sends nothing more.
      expect((await h.desk.decide(id, 'a', 'test')).toast).toBe('Sending');

      h.at(NOW + HOLD - 1);
      expect(await h.desk.releaseHeld()).toBe(NOW + HOLD);
      expect(h.sends).toEqual([]);
      h.at(NOW + HOLD);
      expect(await h.desk.releaseHeld()).toBeNull();
      expect([h.sends, h.status(id)]).toEqual([['Running late.'], 'done']);
      expect(await h.desk.releaseHeld()).toBeNull();
      expect(h.sends).toHaveLength(1);
      expect(h.facts()).toEqual([expect.stringMatching(/approved/), expect.stringMatching(/: done/)]);
    });
  });

  it('an undo before the wake stops the send for good, and is heard as undone', async () => {
    await owner('hold-undo', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('c'));
      await h.desk.decide(id, 'a', 'test');
      const undone = await h.desk.decide(id, 'u', 'test');
      expect(undone.toast).toBe('Undone');
      expect(undone.message).toMatch(/nothing was sent/i);
      h.at(NOW + HOLD);
      expect(await h.desk.releaseHeld()).toBeNull();
      expect([h.sends, h.status(id)]).toEqual([[], 'undone']);
      expect(h.facts()).toEqual([expect.stringMatching(/approved/), expect.stringMatching(/: undone/)]);
      expect((await h.desk.decide(id, 'u', 'test')).toast).toBe('Already handled.');
    });
  });

  it('an undo after the send says it already went, and changes nothing', async () => {
    await owner('hold-late-undo', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('d'));
      await h.desk.decide(id, 'a', 'test');
      h.at(NOW + HOLD);
      await h.desk.releaseHeld();
      const late = await h.desk.decide(id, 'u', 'test');
      expect(late.message).toMatch(/already (went|sent)/i);
      expect([h.sends, h.status(id)]).toEqual([['Running late.'], 'done']);
    });
  });

  it('an undo that lands while the wake re-checks the draft wins: nothing is sent', async () => {
    await owner('hold-undo-race', async state => {
      let gate: Promise<void> = Promise.resolve();
      const attempts: unknown[] = [];
      const h = deskIn(state, { agentMail: {
        intact: async p => { await gate; return agentMailIntact(p, 'mail.example.test'); },
        send: async parts => { attempts.push(parts); return { messageId: '<sent@mail.example.test>' }; },
        sent: () => {},
      } });
      const id = await h.desk.proposeAgentMailSend(await agentMailProposal());
      expect((await h.desk.decide(id, 'a', 'test')).toast).toBe('Sending');
      let open!: () => void;
      gate = new Promise<void>(resolve => { open = resolve; });
      h.at(NOW + HOLD);
      const release = h.desk.releaseHeld();
      expect((await h.desk.decide(id, 'u', 'test')).toast).toBe('Undone');
      open();
      await release;
      expect([attempts, h.status(id)]).toEqual([[], 'undone']);
    });
  });

  it('a second card with the same send key waits on the held one and sends nothing', async () => {
    await owner('hold-same-key', async state => {
      const h = deskIn(state);
      const first = await h.desk.proposeSendMessage(message('e'));
      await h.desk.decide(first, 'a', 'test');
      const second = await h.desk.proposeSendMessage(message('e'));
      expect(second).not.toBe(first);
      expect(await h.desk.decide(second, 'a', 'test')).toEqual({ toast: 'Already handled.', message: 'That message is already being sent or its outcome is unknown. Nothing was sent again.' });
      expect(h.status(second)).toBe('skipped');
      h.at(NOW + HOLD);
      await h.desk.releaseHeld();
      expect(h.sends).toEqual(['Running late.']);
    });
  });

  it('a held send is never closed as expired: approved before the card ran out, it still goes', async () => {
    await owner('hold-expiry', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('f'));
      h.at(NOW + PROPOSAL_TTL_MS - 1);
      await h.desk.decide(id, 'a', 'test');
      h.at(NOW + PROPOSAL_TTL_MS + HOLD);
      h.desk.ledger([]);
      expect(h.status(id)).toBe('held');
      await h.desk.releaseHeld();
      expect([h.sends, h.status(id)]).toEqual([['Running late.'], 'done']);
    });
  });

  it('a held send that can no longer go when its wake comes ends not done, never stays held', async () => {
    await owner('hold-not-sendable', async state => {
      let connected = true;
      const h = deskIn(state, { connected: () => connected });
      const id = await h.desk.proposeSendMessage(message('g'));
      await h.desk.decide(id, 'a', 'test');
      connected = false;
      h.at(NOW + HOLD);
      expect(await h.desk.releaseHeld()).toBeNull();
      expect([h.sends, h.status(id)]).toEqual([[], 'failed']);
    });
  });

  it('the owner asking in their own words stops a held send, even where undo in words is otherwise off', async () => {
    await owner('hold-undo-words', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('h'));
      await h.desk.decide(id, 'a', 'test');
      const tool = approvalHandlers(h.desk).find(handler => handler.name === 'raise_approval')!;
      const ownWords = { userId: 'owner', trigger: 'user_message', turnId: 'turn-undo', runOrigin: 'owner', ownerMessage: { messageRef: 'm1', receivedAt: NOW, ownWordsOnly: true } } as unknown as ToolDispatcherContext;
      expect(await tool.handle({ operation: 'undo', approval_id: id } as never, ownWords)).toMatchObject({ ok: true, data: { outcome: 'Undone' } });
      // Once it is no longer held, undo in words stays off here.
      expect(await tool.handle({ operation: 'undo', approval_id: id } as never, ownWords)).toMatchObject({ ok: false });
      h.at(NOW + HOLD);
      await h.desk.releaseHeld();
      expect([h.sends, h.status(id)]).toEqual([[], 'undone']);
    });
  });

  it('on a chat surface the tap answers with an Undo button, the button stops it, and the wake tells the owner how it went', async () => {
    await owner('hold-chat', async state => {
      const h = deskIn(state, { surface: 'telegram' });
      const kept = await h.desk.proposeSendMessage(message('i', 'Kept.'));
      const undone = await h.desk.proposeSendMessage(message('j', 'Taken back.'));
      for (const id of [kept, undone]) await h.desk.callback({ id: `tap-${id}`, from: { id: 42 }, data: `a:${id}`, message: { message_id: 1, chat: { id: 42 } } }, `tap-${id}`);
      const sending = h.chat.filter(call => call.method === 'sendMessage' && String(call.body.text).startsWith('Sending in'));
      expect(sending.map(call => JSON.stringify(call.body.reply_markup))).toEqual([kept, undone].map(id => expect.stringContaining(`"u:${id}"`)));
      await h.desk.callback({ id: 'tap-undo', from: { id: 42 }, data: `u:${undone}`, message: { message_id: 2, chat: { id: 42 } } }, 'tap-undo');
      h.at(NOW + HOLD);
      await h.desk.releaseHeld();
      expect([h.sends, h.status(kept), h.status(undone)]).toEqual([['Kept.'], 'done', 'undone']);
      expect(h.chat.filter(call => call.method === 'sendMessage').map(call => String(call.body.text))).toEqual(expect.arrayContaining([expect.stringMatching(/^Undone: nothing was sent/), expect.stringMatching(/^Sent: /)]));
    });
  });

  it('an app build before approvals revision 10 reads a held send as outcome unknown, with nothing to decide', async () => {
    await owner('hold-old-app', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('k'));
      await h.desk.decide(id, 'a', 'test');
      const host = { csrf: 'c'.repeat(64), expires: NOW + 3_600_000, storage: state.storage, assertCurrent: async () => {}, sessions: async () => [{ csrf: 'c'.repeat(64), expires: NOW + 3_600_000 }], desk: h.desk };
      const list = async (revision: number) => appApprovalListV1Schema.parse(await (await appApprovalsRequest(new Request('https://telegram-owner/app/v1/approvals', { headers: { [APP_CONTRACT_HEADER]: `approvals=${revision}` } }), host)).json()).approvals.find(item => item.approval_id === id)!;
      expect(await list(9)).toMatchObject({ state: 'outcome_unknown', actions: [] });
      expect((await list(9)).undo_until).toBeUndefined();
      expect(await list(10)).toMatchObject({ state: 'sending', actions: ['undo'], undo_until: NOW + HOLD });
    });
  });

  it('approving in the app is recorded while the send is held; a build before revision 10 is answered outcome unknown', async () => {
    await owner('hold-app-decision', async state => {
      const h = deskIn(state);
      const host = { csrf: 'd'.repeat(64), expires: NOW + 3_600_000, storage: state.storage, assertCurrent: async () => {}, sessions: async () => [{ csrf: 'd'.repeat(64), expires: NOW + 3_600_000 }], desk: h.desk };
      const decide = async (revision: number, key: string) => {
        const id = await h.desk.proposeSendMessage(message(key));
        const [item] = await h.desk.approvals(NOW, { id });
        const response = await appApprovalsRequest(new Request('https://telegram-owner/app/v1/approvals/decisions', { method: 'POST', headers: { [APP_CONTRACT_HEADER]: `approvals=${revision}` },
          body: JSON.stringify({ approval_id: id, action: 'approve', expected_digest: item!.payload_digest, request_id: `req-${key}-0001` }) }), host);
        return { status: response.status, body: await response.json() as { approval_state: string; receipt: { state: string } } };
      };
      expect(await decide(10, 'l')).toMatchObject({ status: 200, body: { approval_state: 'sending', receipt: { state: 'recorded' } } });
      expect(await decide(9, 'm')).toMatchObject({ status: 200, body: { approval_state: 'outcome_unknown', receipt: { state: 'recorded' } } });
      expect(h.sends).toEqual([]);
    });
  });

  it('Waldo\'s list of its cards shows a held send, with when it goes, until it leaves', async () => {
    await owner('hold-list', async state => {
      const h = deskIn(state);
      const id = await h.desk.proposeSendMessage(message('n'));
      await h.desk.decide(id, 'a', 'test');
      expect(h.desk.waiting().find(card => card.approval_id === id)).toMatchObject({ state: 'sending', sends_at: expect.any(String) });
      h.at(NOW + HOLD);
      await h.desk.releaseHeld();
      expect(h.desk.waiting().find(card => card.approval_id === id)).toBeUndefined();
    });
  });
});
