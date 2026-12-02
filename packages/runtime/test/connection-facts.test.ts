import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { InboxFactInput } from '@waldo/contracts';
import { connectionAddedFact, withConnectionFacts } from '../src/channels/connection-facts';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';

// Connecting any app wakes Waldo with one fact the model judges: which app, and the tool that reads it. Code chooses nothing
// about what to explore. Every id is synthetic.
const AT = Date.parse('2026-12-02T09:00:00Z');
const fake = () => ({
  begin: async (raw: string) => (raw.includes('open') ? { kind: 'connected' as const, id: 'mcp-1', name: 'Notion' } : { kind: 'redirect' as const, path: '/x' }),
  finish: async (nonce: string) => (nonce === 'ok' ? { kind: 'linked' as const, id: 'mcp-2', name: 'Linear' } : { kind: 'denied' as const }),
  pollDevice: async (nonce: string) => (nonce === 'ok' ? { kind: 'done' as const, outcome: { kind: 'linked' as const, id: 'mcp-3', name: 'Todoist' } } : { kind: 'wait' as const, at: AT }),
  list: () => [],
});

describe('connecting an app is a fact the next run reads', () => {
  it('every way an MCP server finishes connecting adds one fact; a redirect, a refusal or a wait adds none', async () => {
    const added: InboxFactInput[] = [];
    const mcp = withConnectionFacts(fake() as never, fact => { added.push(fact); }, () => AT);
    await mcp.begin('https://open.example.test/mcp', 'https://waldo.test');
    await mcp.begin('https://signin.example.test/mcp', 'https://waldo.test');
    await mcp.finish('ok', new URLSearchParams());
    await mcp.finish('no', new URLSearchParams());
    await mcp.pollDevice('ok');
    await mcp.pollDevice('later');
    expect(added.map(fact => fact.body)).toEqual([
      { kind: 'connection_added', provider: 'mcp', connection_id: 'mcp-1', name: 'Notion' },
      { kind: 'connection_added', provider: 'mcp', connection_id: 'mcp-2', name: 'Linear' },
      { kind: 'connection_added', provider: 'mcp', connection_id: 'mcp-3', name: 'Todoist' },
    ]);
    expect(mcp.list()).toEqual([]);
  });

  it('the run sees which app and the tool that reads it: search_mcp_tools for a server, the mail and calendar reads for Google', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('connection-facts')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(connectionAddedFact('mcp', 'mcp-1', 'Notion', AT));
      inbox.append(connectionAddedFact('google', 'g-1', 'owner@example.test', AT));
      const facts = loopInboxPort(inbox).since(null, 10).facts;
      expect(facts.map(fact => [fact.source, fact.summary, fact.read_with])).toEqual([
        ['mcp', 'The owner connected Notion (an app Waldo reaches through its tools)', 'search_mcp_tools {"server":"Notion"}'],
        ['google', 'The owner connected the Google account owner@example.test', 'search_communication or query_calendar {"account":"owner@example.test"}'],
      ]);
    });
  });
});
