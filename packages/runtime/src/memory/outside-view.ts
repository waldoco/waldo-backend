import { numericHealthIn } from '../scribe/sanitiser';
import type { Claim, ClaimStore, ConstellationNode } from './claims';
import { HEALTH_NODE_SOURCES, nodeStatementIds, nodeSupports, refSource } from './node-sources';

// A note about the owner's health: a health note, one filed under body or mind, one stating a reading, or a read Waldo drew from a
// health source. While the owner keeps health out of memory (their health-processing consent), such notes stay out of what a
// call reads (withoutHealth), and no constellation drawn from them goes either.
export const healthNote = (claim: Claim): boolean =>
  claim.kind === 'health' || claim.area === 'body' || claim.area === 'mind' || numericHealthIn(claim.text) || HEALTH_NODE_SOURCES.has(refSource(claim.source_ref));

// A constellation in the health, body or mind domain, or resting on a note left out, stays out too.
export const withoutHealth = (store: ClaimStore): ClaimStore => {
  const kept = (claim: Claim) => !healthNote(claim);
  const nodes = () => {
    const all = store.allClaims();
    const dropped = (node: ConstellationNode) => ['health', 'body', 'mind'].includes(node.domain) || nodeSupports(all, node).some((claim) => !kept(claim));
    return store.nodes().filter((node) => !dropped(node));
  };
  return {
    ...store,
    claims: (status) => store.claims(status).filter(kept),
    recall: (query, limit, near) => store.recall(query, limit, near).filter(kept),
    recallReplaced: (query, limit) => store.recallReplaced(query, limit).filter(kept),
    replacedClaims: (limit) => store.replacedClaims(limit).filter(kept),
    nodes,
    edges: () => { const kept = new Set(nodes().map((node) => node.id)); return store.edges().filter((edge) => kept.has(edge.from_id) && kept.has(edge.to_id)); },
    statements: () => { const statements = store.statements(), kept = new Set(nodes().flatMap((node) => nodeStatementIds(statements, node.id))); return statements.filter((claim) => kept.has(claim.id)); },
  };
};

// What a model call built from outside content reads: the owner's whole memory, marked as built from outside content so each
// note is shown with its origin. Body and mind are in it like anything else; only the model's malicious-intent flag restricts it.
export const outsideView = (store: ClaimStore): ClaimStore => ({ ...store, builtFromOutside: true });
