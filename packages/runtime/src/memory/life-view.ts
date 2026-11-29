import { claimConfidence, type Claim, type ClaimStore } from './claims';

// ONE_LOOP: the life model is the owner's existing memory, read as one map: spots are the claims rows and the constellation is
// constellation_nodes and constellation_edges (owner ruling, 29 Nov). This module only reads it for a run; every write still
// goes through the claim store's own writers, so "What Waldo knows", forget, deletion, the console and the memory graph keep
// working. The loop reads it through LifeView, so the store behind it can change without touching the loop.
export type LifeView = Readonly<{ summary(): string; goals(): string }>;

// The owner's own words stand over Waldo's reading of them: what they stated or confirmed is set by the owner.
export const setByOwner = (claim: Pick<Claim, 'source'>): boolean => claim.source === 'stated' || claim.source === 'confirmed';

const MAX_SPOTS = 40, MAX_NODES = 12;
// How sure Waldo is of a spot, in the words "What Waldo knows" shows the owner.
const sureness = (claim: Claim): string => {
  if (setByOwner(claim)) return 'owner said';
  const { level, reason } = claimConfidence(claim);
  return `Waldo's reading, ${level}: ${reason}`;
};

export const claimsLifeView = (store: Pick<ClaimStore, 'claims' | 'nodes'>): LifeView => ({
  summary: () => {
    const spots = store.claims().filter(claim => claim.kind !== 'goal')
      .sort((a, b) => Number(setByOwner(b)) - Number(setByOwner(a))).slice(0, MAX_SPOTS);
    const nodes = store.nodes().filter(node => node.status === 'active').slice(0, MAX_NODES);
    if (!spots.length && !nodes.length) return 'Life model: nothing yet.';
    return [
      'Life model (search_memory reads more):',
      ...nodes.map(node => `- pattern [${node.domain}] ${node.label}: ${node.summary}`),
      ...spots.map(claim => `- [${claim.kind}${claim.area ? `/${claim.area}` : ''}] ${claim.text} (${sureness(claim)}; spot ${claim.id})`),
    ].join('\n');
  },
  goals: () => store.claims().filter(claim => claim.kind === 'goal').slice(0, 12).map(claim => `- ${claim.text}`).join('\n'),
});
