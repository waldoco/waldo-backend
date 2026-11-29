import { numericHealthIn } from '../scribe/sanitiser';
import { healthDepartment, type ClaimStore, type HealthDepartment } from './claims';

// One standing baseline in words per health department: what is usual for the owner and how steady it is. Waldo writes it
// as its read (the health intake, the weekly pass) and revises it as evidence changes. A revision supersedes the current
// entry, so its history stays readable; the owner's own baseline (their correction in "What Waldo knows") stands, and
// Waldo's later read never replaces it. Never a reading: synced numbers are read live and never kept.
export type BaselineWrite = Readonly<{
  department: string; text: string; confidence: 'high' | 'medium' | 'low'; confidenceReason: string;
  evidence: readonly Readonly<{ ref: string; label: string }>[]; source: string;
}>;
export type BaselineOutcome = Readonly<{ status: 'stored' | 'revised' | 'unchanged'; id: number }> | Readonly<{ status: 'owner_holds'; id: number }>
  | Readonly<{ status: 'refused'; reason: 'department' | 'reading' | 'health_off' }>;

export const currentBaseline = (claims: Pick<ClaimStore, 'claims'>, department: HealthDepartment) =>
  claims.claims().find(claim => claim.baseline === 1 && claim.department === department) ?? null;

export const setHealthBaseline = (claims: ClaimStore, write: BaselineWrite, at: string): BaselineOutcome => {
  // The owner's health-memory setting: off, no health entry is kept.
  if (claims.keepsHealth?.() === false) return { status: 'refused', reason: 'health_off' };
  const department = healthDepartment(write.department);
  if (!department) return { status: 'refused', reason: 'department' };
  const text = write.text.trim();
  if ([text, write.confidenceReason, ...write.evidence.map(ref => ref.label)].some(numericHealthIn)) return { status: 'refused', reason: 'reading' };
  const current = currentBaseline(claims, department);
  if (current?.origin === 'owner') return { status: 'owner_holds', id: current.id };
  if (current && current.text === text) return { status: 'unchanged', id: current.id };
  const claim = { kind: 'health', text, source: 'inferred', evidence: write.source, origin: 'agent', area: department === 'mind_cognition' ? 'mind' : 'body',
    department, baseline: true, evidence_refs: write.evidence.map(ref => ({ kind: 'health' as const, ref: ref.ref, label: ref.label })) };
  let id: number | undefined;
  if (current) {
    if (!claims.correct(current.id, claim, at)) return { status: 'owner_holds', id: current.id };
    // The new version is the row that supersedes the current one.
    id = claims.claims().find(row => row.supersedes_id === current.id)?.id;
  } else {
    claims.add(claim, at);
    id = claims.lastClaimId();
  }
  if (id === undefined) throw new Error('baseline write left no row');
  claims.setConfidence(id, write.confidence, write.confidenceReason);
  return { status: current ? 'revised' : 'stored', id };
};
