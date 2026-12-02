import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import type { McpConnections } from '../src/connectors/mcp-connections';
import { endRunCall, nothingToSend } from './helpers/run-end';
import { presenceAuthority } from './helpers/directory-presence';
import { fakeMcpWorld } from './support/fake-mcp-world';

// Connecting any app wakes Waldo on the real owner object: one fact names the app, a facts run is armed for it, and that run
// searches and reads the app on its own judgment, with no card for a read. Every id and value is synthetic.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    const reply = (call?: Call) => ({ ok: true as const, data: { model: request.request.model, text: call ? '' : 'Done.', ...(call ? { tool_calls: [{ call_id: `c${model.script.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply();
    model.requests.push(sent);
    const offered = (name: string) => request.request.tools?.some(tool => tool.name === name) === true;
    const head = sent.includes('This run:') ? model.script[0] : undefined;
    const call = !head ? undefined : offered(head.name) ? head : offered('use_tool') ? { name: 'use_tool', arguments: JSON.stringify({ name: head.name, arguments: JSON.parse(head.arguments) }) } : undefined;
    if (call) model.script.shift();
    return reply(call);
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');

const OWNER_ID = '5d1b7c2e-8a4f-4e06-b3d9-2f7a6c1e9b40';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T10:00:00Z`);
const ORIGIN = 'https://mcp.notes-fixture.example.com';
const server = fakeMcpWorld({ auth: false, origin: ORIGIN, tools: [{ name: 'list_notes', description: 'List the notes in the workspace.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
  results: name => ({ content: [{ type: 'text', text: name === 'list_notes' ? 'Note: quarterly plan draft' : 'unexpected' }] }) });

beforeEach(() => {
  model.script = []; model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).origin === ORIGIN) return server.fetcher(input, init);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    if (fn === 'owner_heartbeat') return Response.json(true);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('connecting an app wakes a run that explores it', () => {
  it('an MCP server connected with no sign-in writes one fact, arms one facts run, and that run searches and reads the app with no card', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('connection-added-loop')), async (_instance, state) => {
      const name = 'connection-added-loop';
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      state.storage.kv.put('origin', 'https://waldo.fixture.example.com');
      const owner = new OwnerDO(state, { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined, WALDO_TOOL_LOADER: 'harness' });
      try {
        const begun = await (owner as unknown as { mcp(): McpConnections }).mcp().begin(`${ORIGIN}/mcp`, 'https://waldo.fixture.example.com');
        if (begun.kind !== 'connected') throw new Error(`expected a connection with no sign-in, got ${JSON.stringify(begun)}`);
        const facts = state.storage.sql.exec<{ kind: string; body: string }>('SELECT kind, body FROM inbox_facts').toArray();
        expect(facts).toEqual([{ kind: 'connection_added', body: JSON.stringify({ kind: 'connection_added', provider: 'mcp', connection_id: begun.id, name: begun.name }) }]);
        await vi.waitFor(() => expect(loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now).upcoming().filter(job => job.kind === 'facts')).toHaveLength(1));

        vi.setSystemTime(NOW + 10 * 60_000);
        model.script = [
          { name: 'search_mcp_tools', arguments: JSON.stringify({ server: begun.name }) },
          { name: 'read_mcp_tool', arguments: JSON.stringify({ server: begun.name, tool: 'list_notes', args: {} }) },
          endRunCall(nothingToSend('looked through the new notes app')),
        ];
        await state.storage.deleteAlarm();
        await owner.alarm();

        expect(model.script).toEqual([]);
        const loopRun = model.requests.find(sent => sent.includes('This run:')) ?? '';
        expect(loopRun).toContain(`The owner connected ${begun.name}`);
        expect(loopRun).toContain(`search_mcp_tools {\\"server\\":\\"${begun.name}\\"}`);
        const sent = model.requests.join('\n');
        expect(sent).toContain('\\"tool\\":\\"list_notes\\",\\"runs\\":\\"without_asking\\"');
        expect(sent).toContain('Note: quarterly plan draft');
        expect(server.calls.filter(call => call.method === 'tools/call').map(call => call.name)).toEqual(['list_notes']);
        const ledger = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ledger'").one().n;
        expect(ledger ? state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM ledger').one().n : 0).toBe(0);
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
