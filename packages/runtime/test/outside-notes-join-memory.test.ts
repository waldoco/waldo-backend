import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { applyPromotion, claimStore, memoryPrompt, turnMemoryPrompt } from '../src/memory/claims';
import { ownerProfilePrompt } from '../src/memory/owner-profile';
import { workerMemoryBrief } from '../src/memory/worker-brief';

// Owner ruling, 30 November 2026: what Waldo learns from mail and calendar joins standing memory on Waldo's judgment,
// labelled with its source, with no confirmation step; it may be pinned and promoted; the owner's entries win. Synthetic
// notes only.
let sequence = 0;
const withStore = <T>(fn: (store: ReturnType<typeof claimStore>) => T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`outside-notes-${sequence++}`)), (_i, state) => fn(claimStore(state.storage.sql, work => state.storage.transactionSync(work))));
const AT = '2026-11-30T04:00:00Z';
const OUTSIDE = { source: 'inferred', origin: 'untrusted', source_ref: 'outside: mail from dana@example.com, 2026-11-29' } as const;

describe('notes learned from mail and calendar', () => {
  it('are recalled by a default store, current and replaced, and every listing marks them as outside content', async () => {
    await withStore(store => {
      store.add({ kind: 'fact', text: 'Board meets on the first Monday of each month', evidence: 'Board pack for Monday', ...OUTSIDE }, AT);
      expect(store.recall('board monday').map(claim => claim.text)).toEqual(['Board meets on the first Monday of each month']);
      const [note] = store.claims();
      store.retire(note!.id, '2026-11-30T05:00:00Z', 'waldo');
      expect(store.recallReplaced('board').map(claim => claim.id)).toEqual([note!.id]);
      expect(store.replacedClaims().map(claim => claim.id)).toEqual([note!.id]);
      store.add({ kind: 'routine', text: 'Pays the studio rent on the fifth', evidence: 'Rent reminder', ...OUTSIDE }, AT);
      expect(memoryPrompt(store)).toMatch(/<claim id="\d+" kind="routine"[^>]* origin="outside"/);
    });
  });

  it('reach a task worker whole and labelled with where they came from', async () => {
    await withStore(store => {
      const text = `Juniper Labs renewal: ${'terms '.repeat(150)}end`;
      store.add({ kind: 'fact', text, evidence: 'Renewal terms attached', ...OUTSIDE }, AT);
      const [note] = store.claims();
      const brief = workerMemoryBrief(store.claims(), `Check c${note!.id} against the contract`);
      expect(brief).toContain('1 entries');
      expect(brief).toContain(text);
      expect(brief).toContain('learned from outside content');
    });
  });

  it('may be pinned by Waldo, as Waldo\'s own reads may, and then show on every turn labelled, a read with a health number too', async () => {
    await withStore(store => {
      store.add({ kind: 'fact', text: 'Works with Juniper Labs on the Q1 launch', evidence: 'Kickoff invite', ...OUTSIDE }, AT);
      store.add({ kind: 'health', text: 'Sees a physio on Thursdays', evidence: 'Clinic reminder', ...OUTSIDE }, AT);
      store.add({ kind: 'health', text: 'Resting heart rate was 52 bpm on the clinic report', evidence: 'Clinic report', ...OUTSIDE }, AT);
      store.add({ kind: 'routine', text: 'Answers mail in one batch after lunch', source: 'inferred', evidence: 'Waldo saw it all week', origin: 'agent', source_ref: 'waldo run, run-1' }, AT);
      const [work, physio, reading, batch] = [...store.claims()].sort((a, b) => a.id - b.id);
      expect(store.pin(work!.id, 'facts', 0, 'waldo')).toBe(true);
      expect(store.pin(physio!.id, 'facts', 1, 'waldo')).toBe(true);
      expect(store.pin(reading!.id, 'facts', 2, 'waldo')).toBe(true);
      expect(store.pin(batch!.id, 'facts', 3, 'waldo')).toBe(true);
      const turn = turnMemoryPrompt(store, '');
      expect(turn).toContain(`c${work!.id} · from outside content] Works with Juniper Labs on the Q1 launch`);
      expect(turn).toContain(`c${physio!.id} · from outside content] Sees a physio on Thursdays`);
      expect(turn).toContain(`c${batch!.id} · waldo's read] Answers mail in one batch after lunch`);
      expect(turn).toContain('neither is the owner\'s words');
      expect(turn).toContain(`c${reading!.id} · from outside content] Resting heart rate was 52 bpm on the clinic report`);
      expect(ownerProfilePrompt(store, '')).toContain('Works with Juniper Labs on the Q1 launch');
    });
  });

  it('may be promoted under a constellation once seen twice, health in words included; a read with a health number may not', async () => {
    await withStore(store => {
      store.add({ kind: 'pattern', text: 'Late replies on launch weeks', evidence: 'Thread', ...OUTSIDE }, AT);
      store.add({ kind: 'observation', text: 'Short evenings before launches', evidence: 'Invite', ...OUTSIDE }, AT);
      store.add({ kind: 'health', text: 'Physio on launch weeks', evidence: 'Clinic', ...OUTSIDE }, AT);
      store.add({ kind: 'health', text: 'Slept 5 hours before the launch', evidence: 'Report', ...OUTSIDE }, AT);
      const claims = [...store.claims()].sort((a, b) => a.id - b.id);
      for (const claim of claims) store.seen(claim.id, '2026-11-30T05:00:00Z');
      const detail = applyPromotion(store, JSON.stringify({
        constellations: [{ id: null, replaces: [], area: 'work', label: 'Launch weeks', summary: 'Launch weeks run late', strength: 0.7, spots: claims.slice(0, 3).map(claim => claim.id) }],
        links: [], promoted: claims.map(claim => claim.id),
      }), '2026-11-30T05:00:00Z');
      expect(detail).toBe('nodes1 edges0 promoted3 rejected1');
      expect(store.claims('promoted').map(claim => claim.kind).sort()).toEqual(['health', 'observation', 'pattern']);
    });
  });
});
