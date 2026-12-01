import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { approvalDesk, PROPOSAL_TTL_MS } from '../src/channels/approvals';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import { appCaller } from '../src/channels/surfaces/app';
import type { GoogleClient } from '../src/connectors/google';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';

// A card the brain raised comes back to the brain as facts: each state once, the owner's decision armed at once, an expiry or
// an effect's end on the inbox's usual window. Synthetic cards only.
const NOW = Date.UTC(2026, 9, 10, 9, 0, 0);

const deskIn = (state: DurableObjectState, sendMessage?: () => Promise<{ provider_id: string }>) => {
  let now = NOW, n = 0;
  const windows: (number | undefined)[] = [];
  const store = inboxStore(state.storage.sql, () => now);
  const desk = approvalDesk(state.storage.sql, { owner: 7_000_000_000_001, surface: 'app', call: appCaller(), newId: () => `fact${++n}`, now: () => now,
    timezone: 'UTC', log: () => {}, google: async () => ({}) as GoogleClient, currentRunRef: () => 'run-raised', effects: ownerEffectLedger(state.storage, () => now),
    inbox: windowMs => { windows.push(windowMs); return store; }, ...(sendMessage ? { sendMessage } : {}) });
  const facts = () => loopInboxPort(store).since(null, 50).facts.map(fact => fact.summary);
  return { desk, facts, windows, clock: { set: (ms: number) => { now = ms; } } };
};
const message = (key: string) => ({ channel: 'whatsapp' as const, content: 'Running late.', idempotency_key: key.repeat(64) });

describe('approval facts from the desk', () => {
  it('an approved send is heard as approved at once, then as done, each once', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`approval-facts-approve-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (_instance, state) => {
      const { desk, facts, windows } = deskIn(state, async () => ({ provider_id: 'wamid.fixture-1' }));
      const id = await desk.proposeSendMessage(message('a'));
      expect(facts()).toEqual([]);
      await desk.decide(id, 'a', 'test');
      expect(facts()).toEqual([expect.stringMatching(new RegExp(`${id}.*approved, raised by run run-raised`)), expect.stringMatching(/: done/)]);
      expect(windows[0]).toBe(0);
      expect(windows[windows.length - 1]).toBeUndefined();
      // Deciding it again changes nothing and writes no second fact.
      await desk.decide(id, 'a', 'test');
      expect(facts()).toHaveLength(2);
    });
  });

  it('a skip and an edit request are heard at once', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`approval-facts-skip-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (_instance, state) => {
      const { desk, facts, windows } = deskIn(state);
      const skipped = await desk.proposeSendMessage(message('b'));
      const edited = await desk.proposeSendMessage(message('c'));
      await desk.decide(skipped, 's', 'test');
      await desk.decide(edited, 'e', 'test');
      expect(facts()).toEqual([expect.stringMatching(new RegExp(`${skipped}.*skipped`)), expect.stringMatching(new RegExp(`${edited}.*edit requested`))]);
      expect(windows).toEqual([0, 0]);
    });
  });

  it('an expired card is heard on the usual window, once, and a card still waiting says nothing', async () => {
    const stub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`approval-facts-expired-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (_instance, state) => {
      const { desk, facts, windows, clock } = deskIn(state);
      const id = await desk.proposeSendMessage(message('d'));
      desk.ledger([]);
      expect(facts()).toEqual([]);
      clock.set(NOW + PROPOSAL_TTL_MS);
      desk.ledger([]);
      desk.ledger([]);
      expect(facts()).toEqual([expect.stringMatching(new RegExp(`${id}.*expired`))]);
      expect(windows).toEqual([undefined]);
    });
  });
});
