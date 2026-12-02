import { describe, expect, it } from 'vitest';
import { readMcpToolHandler, searchMcpToolsHandler, type McpOwnerServers } from '../src/tools/live/mcp';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';

// What the MCP handlers tell the owner's servers about the turn. A read runs the same in every run, so the read carries no
// turn at all; a search marks the turn the owner asked for in their own words, which decides whether a send as the owner or a
// destructive write would run at once.
const recorder = () => {
  const seen: unknown[] = [];
  const owner: McpOwnerServers = {
    list: () => [{ name: 'notion', runs_without_asking: 1 } as ReturnType<McpOwnerServers['list']>[number]],
    search: async (input) => { seen.push(input.ownerTurn?.('notion')); return { tools: [], servers: [], failures: [] }; },
    invoke: async (input) => { seen.push(Object.keys(input).sort().join(',')); return { server: 'notion', result: {} }; },
    describe: async () => { throw new Error('not used'); },
    checkAnswers: async () => [],
  };
  return { owner, seen };
};
const ctx = (over: Partial<ToolDispatcherContext>): ToolDispatcherContext => ({ authenticatedUserId: 'owner-a', trigger: 'user_message', sourceTaint: null, toolArgSourceTaint: null, ownerInitiated: true, session: {} as ToolDispatcherContext['session'], ...over });
const args = { server: 'notion', tool: 'notion-search', args: { query: 'q' } };
const ownWords = { runOrigin: 'owner', ownerMessage: { messageRef: 'm1', receivedAt: 1, ownWordsOnly: true } } as Partial<ToolDispatcherContext>;

describe('MCP reads and the owner\'s turn', () => {
  it('runs a read with no turn gate in every run, and marks only a turn the owner asked for in their own words', async () => {
    const { owner, seen } = recorder();
    const read = readMcpToolHandler(undefined, undefined, false, owner), search = searchMcpToolsHandler(owner);
    const cases: Partial<ToolDispatcherContext>[] = [
      ownWords,
      { ...ownWords, toolArgSourceTaint: 'external' },
      { ...ownWords, flaggedMalicious: () => true },
      {},
      { ownerInitiated: false },
      { trigger: 'reminder' as ToolDispatcherContext['trigger'] },
    ];
    for (const over of cases) { await read.handle(args, ctx(over)); await search.handle({ query: 'pages' }, ctx(over)); }
    const invoked = 'args,mode,server,tool';
    expect(seen).toEqual([invoked, true, invoked, true, invoked, false, invoked, false, invoked, false, invoked, false]);
  });
});
