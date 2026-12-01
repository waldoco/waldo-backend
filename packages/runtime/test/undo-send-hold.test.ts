import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { agentMailIntact, type AgentMailDeskDep } from '../src/channels/agent-mail/send';
import { approvalDesk, PROPOSAL_TTL_MS } from '../src/channels/approvals';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import { appApprovalLink, appCaller } from '../src/channels/surfaces/app';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';
import { agentMailProposal } from './fixtures/agent-mail-send';

// An approved send waits out the hold before it goes: nothing reaches the provider at approval, the wake sends it once, and an
// undo before then stops it for good. Synthetic cards, recipients and words only.
const NOW = Date.UTC(2026, 9, 10, 9, 0, 0);
const HOLD = 10_000;

const deskIn = (state: DurableObjectState, options: Readonly<{ hold?: number; agentMail?: AgentMailDeskDep; connected?: () => boolean }> = {}) => {
  let now = NOW, n = 0;
  const sends: string[] = [], wakes: number[] = [];
  const store = inboxStore(state.storage.sql, () => now);
  const desk = approvalDesk(state.storage.sql, { owner: 7_000_000_000_001, surface: 'app', call: appCaller(), appLink: appApprovalLink, newId: () => `hold${++n}`, now: () => now,
    timezone: 'UTC', log: () => {}, google: async () => null, effects: ownerEffectLedger(state.storage, () => now), commit: work => state.storage.transactionSync(work),
    inbox: () => store, holdMs: () => options.hold ?? HOLD, holdBy: at => { wakes.push(at); },
    sendMessage: async proposal => { sends.push(proposal.content); return { provider_id: `wamid.${sends.length}` }; },
    ...(options.connected ? { canSendMessage: () => options.connected!() } : {}), ...(options.agentMail ? { agentMail: options.agentMail } : {}) });
  const status = (id: string) => state.storage.sql.exec<{ status: string }>('SELECT status FROM ledger WHERE id = ?', id).one().status;
  const facts = () => loopInboxPort(store).since(null, 50).facts.map(fact => fact.summary);
  return { desk, sends, wakes, status, facts, at: (ms: number) => { now = ms; } };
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
});
