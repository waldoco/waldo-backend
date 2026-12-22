import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { forgetHomeCard, homeCardBook } from '../src/channels/home-card';
import { forgetWaldoNotes, waldoNotesBook } from '../src/channels/waldo-notes';
import { redactToolOutputLedger, toolOutputLedger } from '../src/conversation/tool-output-ledger';
import { claimStore, FORGOTTEN } from '../src/memory/claims';
import { forgetPlans } from '../src/memory/forget-plans';
import { toldToday } from '../src/output/told-today';
import { forgetUntold, untoldBook } from '../src/tasks/loop-run';
import { memoryHandlers, type MemoryToolContext } from '../src/tools/live/memory';

// Owner ruling 15, 30 November 2026: the model finds what to forget, forget_memory returns a plan the owner sees, and nothing
// is deleted, barred or hidden until their yes in a later message of their own. Synthetic owner and text only.
const OWNER = 'owner:1', CHAT = 'app:main', AT = '2026-11-30T10:00:00Z';
const ctx = (ref: string, text: string): MemoryToolContext => ({ authenticatedUserId: OWNER, trigger: 'user_message',
  memoryTurn: { ownerId: OWNER, conversationRef: CHAT, current: { message_ref: ref, text }, recent: [] } } as unknown as MemoryToolContext);
const noTurn = { authenticatedUserId: OWNER, trigger: 'user_message' } as unknown as MemoryToolContext;

const setup = (state: DurableObjectState) => {
  const sql = state.storage.sql;
  const store = claimStore(sql, work => state.storage.transactionSync(work));
  const hidden: string[][] = [];
  // The host's purge job, over the stores the ruling names beside memory, the life model and the constellation.
  const hideHistory = async (texts: readonly string[]) => {
    hidden.push([...texts]);
    forgetWaldoNotes(state.storage, texts, AT); forgetUntold(sql, texts); forgetHomeCard(sql, texts); toldToday(sql).forget(texts); forgetPlans(sql).forget(texts);
    await redactToolOutputLedger(state.storage, texts, FORGOTTEN);
  };
  const handlers = memoryHandlers({ sql, store, conversationRef: CHAT, now: () => new Date(AT), transaction: work => state.storage.transactionSync(work), hideHistory, people: true, confirmFirst: true });
  const forget = handlers.find(handler => handler.name === 'forget_memory')!;
  const call = (args: unknown, context: MemoryToolContext) => forget.handle(forget.schema.parse(args), context) as Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }>;
  return { sql, store, hidden, call };
};
const seed = async (state: DurableObjectState, store: ReturnType<typeof claimStore>) => {
  const sql = state.storage.sql;
  store.add({ kind: 'fact', text: 'Juniper Vale is their landlord', evidence: 'Juniper Vale', source: 'stated', origin: 'owner', source_ref: 'owner, m-0' }, AT);
  store.add({ kind: 'fact', text: 'Runs on Sundays', evidence: 'Sundays', source: 'stated', origin: 'owner', source_ref: 'owner, m-0' }, AT);
  store.people.link(1, [{ name: 'Juniper Vale', role: 'subject', addresses: ['juniper@example.com'] }], AT);
  waldoNotesBook(sql).write({ text: 'Juniper Vale wants the lease signed.', revision: 0, by: 'waldo', outside: false, at: AT });
  homeCardBook(sql).write({ card_id: 'home:1', text: 'Reply to Juniper Vale about the lease.', written_at: 1, day: '2026-11-30', outside: false });
  untoldBook(sql).add(['Reminder set: "call Juniper Vale"']);
  toldToday(sql).recordWaldo({ id: 'act:1', at: Date.parse(AT), surface: null, kind: 'did', text: 'Archived the mail from Juniper Vale' });
  await toolOutputLedger(state.storage).record({ tool: 'gmail_read', ok: true, at: 1, taint: 'external', summary: 'Juniper Vale wrote about the lease' });
};
const TABLES = ['claims', 'entities', 'claim_links', 'waldo_notes', 'home_card', 'wake_untold', 'told_today', 'forget_barriers', 'topic_purge_pending'];
const snapshot = (sql: SqlStorage) => JSON.stringify(TABLES.map(table => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?", table).one().n
  ? sql.exec(`SELECT * FROM ${table}`).toArray() : null));
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`forget-plan-${name}`)), async (_i, state) => work(state));

describe('forget is planned, shown, and done on the owner\'s yes', () => {
  it('a plan names what goes and changes nothing in any store; the yes in the next message reaches every store', async () => {
    await inDo('reach', async state => {
      const { sql, store, hidden, call } = setup(state);
      await seed(state, store);
      const before = snapshot(sql), ledgerBefore = JSON.stringify(await toolOutputLedger(state.storage).recent());
      const planned = await call({ topic: 'Juniper Vale', scope_note: 'everything about Juniper Vale' }, ctx('m-1', 'Forget Juniper Vale'));
      expect(planned).toMatchObject({ ok: true, data: { forgotten_yet: false, notes: [{ id: 1, text: 'Juniper Vale is their landlord' }], words: ['Juniper Vale'] } });
      expect(snapshot(sql)).toBe(before);
      expect(JSON.stringify(await toolOutputLedger(state.storage).recent())).toBe(ledgerBefore);
      expect(hidden).toEqual([]);

      const done = await call({ plan_id: planned.data!.plan_id, scope_note: 'yes' }, ctx('m-2', 'Yes'));
      expect(done).toMatchObject({ ok: true, data: { removed_ids: [1] } });
      expect(store.claims().map(claim => claim.text)).toEqual(['Runs on Sundays']);
      // topic_purge_pending keeps the words in custody until the host's purge job settles them; every other store is clean.
      const left = JSON.stringify(TABLES.filter(table => table !== 'topic_purge_pending').map(table => sql.exec(`SELECT * FROM ${table}`).toArray())) + JSON.stringify(await toolOutputLedger(state.storage).recent());
      expect(left).not.toContain('Juniper Vale');
      expect(left).toContain('Runs on Sundays');
      expect(hidden.flat()).toContain('Juniper Vale');
      // The plan is used once.
      expect(await call({ plan_id: planned.data!.plan_id, scope_note: 'yes' }, ctx('m-3', 'Yes'))).toMatchObject({ ok: false });
    });
  });

  it('a plan runs only from a later owner message: never the turn that planned it, and never without an owner turn', async () => {
    await inDo('refuse', async state => {
      const { sql, store, call } = setup(state);
      await seed(state, store);
      const planned = await call({ claim_ids: [2], scope_note: 'the Sunday runs' }, ctx('m-1', 'Forget that I run on Sundays'));
      const before = snapshot(sql);
      expect(await call({ plan_id: planned.data!.plan_id, scope_note: 'yes' }, ctx('m-1', 'Forget that I run on Sundays'))).toMatchObject({ ok: false });
      expect(await call({ plan_id: planned.data!.plan_id, scope_note: 'yes' }, noTurn)).toMatchObject({ ok: false });
      expect(await call({ plan_id: 'fp_0000000000000000', scope_note: 'yes' }, ctx('m-2', 'Yes'))).toMatchObject({ ok: false });
      expect(snapshot(sql)).toBe(before);
      expect(await call({ plan_id: planned.data!.plan_id, scope_note: 'yes' }, ctx('m-2', 'Yes'))).toMatchObject({ ok: true, data: { removed_ids: [2] } });
    });
  });

  it('a plan confirmed through the owner\'s card (a turn that read outside content) runs from the card\'s replay', async () => {
    await inDo('card', async state => {
      const { store, call } = setup(state);
      await seed(state, store);
      const planned = await call({ claim_ids: [2], scope_note: 'the Sunday runs' }, ctx('m-1', 'Forget that I run on Sundays'));
      const replay = { authenticatedUserId: OWNER, trigger: 'user_message', approvedTaintedAction: { tool: 'forget_memory' } } as unknown as MemoryToolContext;
      expect(await call({ plan_id: planned.data!.plan_id, scope_note: 'yes' }, replay)).toMatchObject({ ok: true, data: { removed_ids: [2] } });
    });
  });

  it('a plan the owner never confirms is gone after a day, and a forget of what it carries drops it', async () => {
    await inDo('expire', async state => {
      const plans = forgetPlans(state.storage.sql);
      const id = plans.save({ messageRef: 'm-1', claimIds: [], texts: ['Juniper Vale'], personSwept: false, literal: true }, Date.parse(AT));
      expect(plans.read(id, Date.parse(AT) + 86_400_000)).not.toBeNull();
      expect(plans.read(id, Date.parse(AT) + 86_400_001)).toBeNull();
      plans.forget(['juniper vale']);
      expect(state.storage.sql.exec('SELECT * FROM forget_plans').toArray()).toEqual([]);
    });
  });
});
