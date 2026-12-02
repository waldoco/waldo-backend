import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import type { McpConnections } from '../connectors/mcp-connections';

// Connecting any app wakes Waldo: one fact naming the app, written to the inbox like every other fact, so the next run sees it
// and judges what to explore with the tool that reads it. Code picks nothing to read.
export const connectionAddedFact = (provider: 'google' | 'mcp', connectionId: string, name: string, at: number): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.connectionAdded(provider, connectionId, at), occurred_at: at,
  body: { kind: 'connection_added', provider, connection_id: connectionId, name: name.slice(0, 200) },
});

// The MCP registry with a fact added on each way a server finishes connecting: at once (no sign-in), on the sign-in callback,
// and on a device code the owner entered.
export const withConnectionFacts = (mcp: McpConnections, append: (fact: InboxFactInput) => void, now: () => number): McpConnections => {
  const added = (id: string, name: string) => append(connectionAddedFact('mcp', id, name, now()));
  return {
    ...mcp,
    async begin(...args) {
      const begun = await mcp.begin(...args);
      if (begun.kind === 'connected') added(begun.id, begun.name);
      return begun;
    },
    async finish(...args) {
      const outcome = await mcp.finish(...args);
      if (outcome.kind === 'linked') added(outcome.id, outcome.name);
      return outcome;
    },
    async pollDevice(...args) {
      const polled = await mcp.pollDevice(...args);
      if (polled.kind === 'done' && polled.outcome.kind === 'linked') added(polled.outcome.id, polled.outcome.name);
      return polled;
    },
  };
};
