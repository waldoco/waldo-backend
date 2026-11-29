import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { firstReport } from '../src/memory/first-report';
import { applyOwnerKnowsEdit } from '../src/memory/owner-edits';

const AT = '2026-11-29T09:00:00.000Z';
const T0 = Date.parse(AT);
const REQ = '0f6b7a8e-9c1d-4e2f-8a3b-5c6d7e8f9a0b';

describe('the dated first report', () => {
  it('is taken once, keeps growing memory out, and changes only by the owner\'s edits, marked as theirs', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('first-report')), async (_i, state) => {
      const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      claims.add({ kind: 'fact', text: 'Works at Acme', source: 'inferred', evidence: 'signature' }, AT);
      claims.add({ kind: 'routine', text: 'Runs before work', source: 'inferred', evidence: 'calendar' }, AT);
      const report = firstReport(state.storage.sql);
      expect(report.read()).toBeNull();
      expect(report.take(claims.claims(), T0)).toBe(true);
      claims.add({ kind: 'goal', text: 'Ship the beta', source: 'stated', evidence: 'chat', origin: 'owner' }, AT);
      expect(report.take(claims.claims(), T0 + 1)).toBe(false);
      const taken = report.read()!;
      expect(taken.taken_at).toBe(T0);
      expect(taken.entries.map(item => item.entry.claim).sort()).toEqual(['Runs before work', 'Works at Acme']);
      const acme = taken.entries.find(item => item.entry.claim === 'Works at Acme')!.entry;
      const edit = { action: 'correct' as const, id: acme.id, claim: 'Works at Globex', request_id: REQ };
      expect(applyOwnerKnowsEdit(claims, edit, AT)).toBe('applied');
      expect(report.ownerEdited(edit, T0 + 2)).toBe(true);
      expect(report.read()!.entries.find(item => item.entry.id === acme.id)).toMatchObject({ corrected_by_owner: true, entry: { claim: 'Works at Globex', set_by: 'owner' } });
      expect(report.read()!.entries.find(item => item.entry.claim === 'Runs before work')).toMatchObject({ corrected_by_owner: false });
      expect(report.ownerEdited({ action: 'retire', id: '99999', request_id: REQ }, T0 + 2)).toBe(false);
    });
  });
});
