import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore, withOutsideNotes } from '../src/memory/claims';
import { outsideView } from '../src/memory/outside-view';

// A run built from outside content reads the owner's whole memory, body and mind included, marked so each note shows its origin.
const AT = '2026-03-01T00:00:00.000Z';
describe('the memory a run built from outside content reads', () => {
  it('holds the owner\'s body and mind notes, their readings and the patterns drawn from them', async () => {
    const seen = await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('outside-view-body')), (_instance, state) => {
      const store = withOutsideNotes(claimStore(state.storage.sql, (work) => state.storage.transactionSync(work)));
      store.add({ kind: 'health', text: 'HRV dipped to 38 ms after the late call', source: 'inferred', evidence: 'health plane', origin: 'agent', source_ref: 'health:hrv:2026-02-27', area: 'body' }, AT);
      store.add({ kind: 'fact', text: 'Feels flat the morning after a late call', source: 'stated', evidence: 'owner said so', origin: 'owner', source_ref: 'owner, tg-12', area: 'mind' }, AT);
      const [hrv, flat] = store.claims().map((claim) => claim.id);
      store.saveNode({ id: null, domain: 'body', label: 'HRV 38 ms after late calls', summary: 'Your HRV dips after a late call.', strength: 0.7, status: 'active', supporting_spots: [hrv!, flat!] }, AT);
      const view = outsideView(store);
      return { claims: view.claims().map((claim) => claim.text), nodes: view.nodes().map((node) => node.label), marked: view.builtFromOutside };
    });
    expect([...seen.claims].sort()).toEqual(['Feels flat the morning after a late call', 'HRV dipped to 38 ms after the late call']);
    expect(seen.nodes).toEqual(['HRV 38 ms after late calls']);
    expect(seen.marked).toBe(true);
  });
});
