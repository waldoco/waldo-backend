import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { applyClaimOps, claimConfidence, claimStore, evidenceRefsOf, withOutsideNotes } from '../src/memory/claims';
import { claimsLifeView } from '../src/memory/life-view';
import { memoryHandlers } from '../src/tools/live/memory';

const AT = '2026-11-30T08:00:00.000Z';
const ops = (partial: Record<string, unknown>) => JSON.stringify({ add: [], corrections: [], retire: [], merge: [], rewrite: [], seen: [], confirm: [], dismiss: [], forget_claims: [], forget_nodes: [], forget_topic: null, pin: [], unpin: [], areas: [], confidence: [], ...partial });

describe('confidence in words and evidence pointers', () => {
  it('reads from the record until the model sets it, and the model revises it with a reason; the owner\'s entry stays theirs', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('claim-confidence')), async (_i, state) => {
      const store = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      store.add({ kind: 'fact', text: 'Works at Acme', source: 'inferred', evidence: 'signature' }, AT);
      const read = store.lastClaimId();
      store.add({ kind: 'fact', text: 'Lives in Pune', source: 'stated', evidence: 'owner', origin: 'owner', source_ref: 'owner, app-1' }, AT);
      const mine = store.lastClaimId();
      const get = (id: number) => store.claims().find(claim => claim.id === id)!;
      expect(claimConfidence(get(read))).toEqual({ level: 'low', reason: 'inferred once' });
      expect(claimConfidence(get(mine))).toEqual({ level: 'high', reason: 'the owner said it' });
      store.seen(read, AT);
      expect(claimConfidence(get(read))).toEqual({ level: 'medium', reason: 'inferred, seen 2 times' });
      const summary = applyClaimOps(withOutsideNotes(store), ops({ confidence: [{ id: read, level: 'high', reason: 'three signatures and a calendar invite agree' }, { id: mine, level: 'low', reason: 'unsure' }] }), AT, 'owner, day', undefined, { owner: '' }, false, undefined, true);
      expect(typeof summary).toBe('string');
      expect(claimConfidence(get(read))).toEqual({ level: 'high', reason: 'three signatures and a calendar invite agree' });
      expect(claimConfidence(get(mine))).toEqual({ level: 'high', reason: 'the owner said it' });
      expect(store.setConfidence(read, 'low', '   ')).toBe(false);
    });
  });
  it('keeps the evidence pointers an add proposal carries, deduped, of known kinds, a reading kept as Waldo saw it', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('claim-evidence')), async (_i, state) => {
      const store = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      const refs = [{ kind: 'calendar', ref: 'evt-1', label: 'Morning run, Tuesday' }, { kind: 'calendar', ref: 'evt-1', label: 'Morning run, Tuesday' }, { kind: 'mail', ref: 'msg-9', label: 'Club newsletter' },
        { kind: 'health', ref: 'day-1', label: 'resting heart rate 52' }, { kind: 'nonsense', ref: 'x', label: 'y' }];
      applyClaimOps(store, ops({ add: [{ kind: 'routine', text: 'Runs before work', source: 'inferred', evidence: 'calendar and club mail', touches_forgotten: false, aliases_touch_forgotten: false, aliases: [], area: 'body', evidence_refs: refs }] }), AT);
      const added = store.claims().find(claim => claim.text === 'Runs before work')!;
      expect(evidenceRefsOf(added)).toEqual([
        { kind: 'calendar', ref: 'evt-1', label: 'Morning run, Tuesday' },
        { kind: 'mail', ref: 'msg-9', label: 'Club newsletter' },
        { kind: 'health', ref: 'day-1', label: 'resting heart rate 52' },
      ]);
    });
  });
  it('shows the model the same confidence words and sources the owner sees: in read_memory and in the life model summary', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('claim-readback')), async (_i, state) => {
      const store = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      store.add({ kind: 'routine', text: 'Runs before work', source: 'inferred', evidence: 'calendar', evidence_refs: [{ kind: 'calendar', ref: 'evt-1', label: 'Morning run, Tuesday' }] }, AT);
      const id = store.lastClaimId();
      store.setConfidence(id, 'medium', 'three morning runs on the calendar this month');
      expect(claimsLifeView(store).summary()).toContain('Runs before work (Waldo\'s reading, medium: three morning runs on the calendar this month;');
      const read = memoryHandlers({ sql: state.storage.sql, store, conversationRef: 'owner', hideHistory: async () => undefined }).find(handler => handler.name === 'read_memory')!;
      const result = await read.handle({ ids: [id] } as never, {} as never) as { ok: boolean; data: { claims: Array<Record<string, unknown>> } };
      expect(result.data.claims[0]).toMatchObject({ confidence: { level: 'medium', reason: 'three morning runs on the calendar this month' }, learned_from: [{ kind: 'calendar', ref: 'evt-1', label: 'Morning run, Tuesday' }] });
    });
  });
});
