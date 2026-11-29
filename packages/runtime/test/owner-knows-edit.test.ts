import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { claimStore } from '../src/memory/claims';
import { applyOwnerKnowsEdit } from '../src/memory/owner-edits';

const AT = '2026-11-29T09:00:00.000Z';
const REQ = '0f6b7a8e-9c1d-4e2f-8a3b-5c6d7e8f9a0b';

describe('owner edits from What Waldo knows', () => {
  it('a correction replaces Waldo\'s read as the owner\'s entry, and Waldo cannot replace it back', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('knows-edit')), async (_i, state) => {
      const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      claims.add({ kind: 'fact', text: 'Works at Acme', source: 'inferred', evidence: 'mail signature' }, AT);
      const read = claims.claims().find(claim => claim.text === 'Works at Acme')!;
      expect(applyOwnerKnowsEdit(claims, { action: 'correct', id: String(read.id), claim: 'Works at Globex', request_id: REQ }, AT)).toBe('applied');
      const owned = claims.claims().find(claim => claim.text === 'Works at Globex')!;
      expect(owned).toMatchObject({ origin: 'owner', source: 'stated', verification_status: 'owner-grounded', supersedes_id: read.id });
      expect(claims.claims().some(claim => claim.id === read.id)).toBe(false);
      expect(claims.correct(owned.id, { kind: 'fact', text: 'Works at Acme', source: 'inferred', evidence: 'mail signature' }, AT)).toBe(false);
      expect(claims.claims().find(claim => claim.id === owned.id)?.text).toBe('Works at Globex');
    });
  });
  it('confirm grounds, retire ends, add writes the owner\'s entry, and unknown or undo say so', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('knows-edit-2')), async (_i, state) => {
      const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      claims.add({ kind: 'routine', text: 'Runs before work', source: 'inferred', evidence: 'calendar' }, AT);
      const read = claims.claims()[0]!;
      expect(applyOwnerKnowsEdit(claims, { action: 'confirm', id: String(read.id), request_id: REQ }, AT)).toBe('applied');
      expect(claims.claims()[0]).toMatchObject({ origin: 'owner', verification_status: 'owner-grounded' });
      expect(applyOwnerKnowsEdit(claims, { action: 'add', kind: 'projects', claim: 'Ship the beta', request_id: REQ }, AT)).toBe('applied');
      expect(claims.claims().find(claim => claim.text === 'Ship the beta')).toMatchObject({ kind: 'goal', origin: 'owner', source: 'stated' });
      expect(applyOwnerKnowsEdit(claims, { action: 'retire', id: String(read.id), request_id: REQ }, AT)).toBe('applied');
      expect(claims.claims().some(claim => claim.id === read.id)).toBe(false);
      expect(applyOwnerKnowsEdit(claims, { action: 'retire', id: '99999', request_id: REQ }, AT)).toBe('not_found');
      expect(applyOwnerKnowsEdit(claims, { action: 'undo_revision', id: String(read.id), revision: 1, request_id: REQ }, AT)).toBe('unsupported');
    });
  });
  it('the owner lock holds in the store: Waldo cannot retire or merge an owner entry, the owner can retire it', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('owner-lock')), async (_i, state) => {
      const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      claims.add({ kind: 'fact', text: 'Lives in Pune', source: 'stated', evidence: 'owner said so', origin: 'owner' }, AT);
      claims.add({ kind: 'fact', text: 'Often in Mumbai', source: 'inferred', evidence: 'calendar' }, AT);
      const owned = claims.claims().find(claim => claim.text === 'Lives in Pune')!;
      const read = claims.claims().find(claim => claim.text === 'Often in Mumbai')!;
      expect(claims.retire(owned.id, AT, 'waldo')).toBe(false);
      expect(claims.combine([owned.id, read.id], { kind: 'fact', text: 'Splits time between Pune and Mumbai' }, AT)).toBeNull();
      expect(claims.claims().map(claim => claim.text).sort()).toEqual(['Lives in Pune', 'Often in Mumbai']);
      expect(claims.retire(read.id, AT, 'waldo')).toBe(true);
      expect(claims.retire(owned.id, AT, 'owner')).toBe(true);
      expect(claims.claims()).toHaveLength(0);
    });
  });
});
