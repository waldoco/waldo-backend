import type { ClaimStore } from './claims';
import { setByOwner } from './life-view';

// An entry's revision history, read from the supersedes chain: revision 0 is the first version and each correction after it
// is the next revision. Nothing is rewritten. Putting an earlier version back is the owner's own correction, written as a
// new revision on top, so the owner's restore wins over Waldo's read and the chain keeps every step. Forget deletes the
// whole chain (claims.ts lineageOf), so a forgotten entry leaves no history to read.
export type Revision = Readonly<{ revision: number; id: number; text: string; set_by: 'owner' | 'waldo'; at: string; current: boolean }>;

export const revisionsOf = (claims: Pick<ClaimStore, 'versions'>, id: number): readonly Revision[] | null => {
  const chain = claims.versions(id);
  if (!chain.length) return null;
  return chain.map((row, index) => ({ revision: index, id: row.id, text: row.text, set_by: setByOwner(row) ? 'owner' as const : 'waldo' as const, at: row.created_at, current: index === chain.length - 1 }));
};

export type RestoreOutcome = 'applied' | 'unchanged' | 'not_found';
// "Undo revision r" puts the entry back as it was before revision r: the text of revision r - 1, as a new revision.
export const restoreRevision = (claims: Pick<ClaimStore, 'versions' | 'correct'>, id: number, revision: number, at: string, ref: string): RestoreOutcome => {
  const chain = claims.versions(id);
  const current = chain.at(-1);
  if (!current || current.id !== id || current.status !== 'active' || revision < 1 || revision >= chain.length) return 'not_found';
  const earlier = chain[revision - 1]!;
  if (earlier.text === current.text) return 'unchanged';
  const restored: Parameters<ClaimStore['correct']>[1] = { kind: current.kind, text: earlier.text, source: 'stated', evidence: `The owner put back an earlier version in What Waldo knows: ${earlier.text}`,
    origin: 'owner', source_ref: ref, ...(current.department ? { department: current.department } : {}), ...(current.baseline ? { baseline: true } : {}) };
  return claims.correct(id, restored, at) ? 'applied' : 'not_found';
};

