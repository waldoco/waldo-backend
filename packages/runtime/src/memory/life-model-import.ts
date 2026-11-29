import type { Claim } from './claims';
import type { LifeKind, LifeModel } from './life-model';

// ONE_LOOP: the life model takes over the owner's scattered memory. Each active claim is copied once, keyed by its id, so
// running the import again changes nothing. What the owner said or confirmed comes in as the owner's (locked); what Waldo
// inferred comes in as Waldo's, which it may revise. A health claim Waldo inferred with a number in it is not copied (the
// life model never holds one), and is counted so nothing is dropped unseen.
const KIND: Readonly<Record<string, LifeKind>> = {
  fact: 'profile', preference: 'profile', routine: 'profile', pattern: 'profile', observation: 'profile',
  goal: 'projects', followup: 'projects', event: 'projects', health: 'health',
};
const OWNER_SOURCES = new Set(['stated', 'confirmed']);

export type ImportReceipt = Readonly<{ copied: number; present: number; refused: number }>;

export const importClaims = (model: LifeModel, claims: readonly Claim[], now: number): ImportReceipt => {
  let copied = 0, present = 0, refused = 0;
  for (const claim of claims) {
    const id = `claim-${claim.id}`;
    if (model.get(id) !== null) { present += 1; continue; }
    const kind = KIND[claim.kind] ?? 'profile';
    const result = model.apply(
      { op: 'add', kind, ...(kind === 'health' ? { department: 'conditions_goals' as const } : {}), claim: claim.text, evidence: [claim.kind === 'goal' ? `goal:${claim.id}` : `claim:${claim.id}`], confidence: OWNER_SOURCES.has(claim.source) ? 1 : 0.6 },
      { by: OWNER_SOURCES.has(claim.source) ? 'owner' : 'waldo', external: claim.origin === 'outside', now, newId: () => id },
    );
    if (result.ok) copied += 1; else refused += 1;
  }
  return { copied, present, refused };
};

// The goals standing file, rendered from the life model's entries that carry a goal pointer.
export const goalsFile = (model: LifeModel): string => {
  const goals = model.active().filter(entry => entry.evidence.some(ref => ref.startsWith('goal:')));
  return goals.length ? goals.map(entry => `- ${entry.claim}`).join('\n') : '';
};
