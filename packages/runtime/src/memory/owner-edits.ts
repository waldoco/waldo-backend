import type { ClaimStore } from './claims';
import { restoreRevision } from './revisions';

// The owner's own edit from "What Waldo knows". The owner's word wins over Waldo's inference, so this is applied in code at
// once, as the owner's entry (origin owner, source stated, owner-grounded), never handed to the model to weigh. The loop is
// still told, so the run that follows reads the edit and adjusts around it. Every change keeps its history: a correction
// supersedes the old row and a retire ends it.
export type OwnerKnowsEdit =
  | Readonly<{ action: 'correct'; id: string; claim: string; request_id: string }>
  | Readonly<{ action: 'confirm'; id: string; request_id: string }>
  | Readonly<{ action: 'retire'; id: string; request_id: string }>
  | Readonly<{ action: 'undo_revision'; id: string; revision: number; request_id: string }>
  | Readonly<{ action: 'add'; kind: 'profile' | 'people' | 'projects' | 'spots' | 'constellation' | 'health'; claim: string; request_id: string; department?: string | null }>;
export type OwnerEditOutcome = 'applied' | 'not_found';

const KIND_OF = { profile: 'fact', people: 'fact', projects: 'goal', spots: 'event', constellation: 'pattern', health: 'health' } as const;

export const applyOwnerKnowsEdit = (claims: Pick<ClaimStore, 'claims' | 'correct' | 'ownerGround' | 'retire' | 'add' | 'versions'>, edit: OwnerKnowsEdit, at: string): OwnerEditOutcome => {
  const ref = `app:knows:${edit.request_id}`;
  if (edit.action === 'add') {
    claims.add({ kind: KIND_OF[edit.kind], text: edit.claim, source: 'stated', evidence: `The owner added this in What Waldo knows: ${edit.claim}`, origin: 'owner', source_ref: ref, ...(edit.kind === 'health' && edit.department ? { department: edit.department } : {}) }, at);
    return 'applied';
  }
  const id = Number(edit.id);
  if (edit.action === 'undo_revision') {
    if (!Number.isSafeInteger(id)) return 'not_found';
    const restored = restoreRevision(claims, id, edit.revision, at, ref);
    return restored === 'not_found' ? 'not_found' : 'applied';
  }
  const old = Number.isSafeInteger(id) ? [...claims.claims(), ...claims.claims('promoted')].find(claim => claim.id === id) : undefined;
  if (!old) return 'not_found';
  if (edit.action === 'confirm') return claims.ownerGround(id, at, ref) ? 'applied' : 'not_found';
  if (edit.action === 'retire') return claims.retire(id, at, 'owner') ? 'applied' : 'not_found';
  return claims.correct(id, { kind: old.kind, text: edit.claim, source: 'stated', evidence: `The owner corrected this in What Waldo knows: ${edit.claim}`, origin: 'owner', source_ref: ref }, at) ? 'applied' : 'not_found';
};
