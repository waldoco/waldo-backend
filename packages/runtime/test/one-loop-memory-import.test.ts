import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxFactInput } from '@waldo/contracts';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { uploadKeeper } from '../src/channels/upload-keeper';
import { workspaceOwnerHost } from '../src/channels/workspace-host';
import { claimStore } from '../src/memory/claims';
import { keepMemoryText } from '../src/onboarding/memory-file';
import { ensureSchema } from '../src/tracer/schema';
import { endRunCall, nothingToSend } from './helpers/run-end';
import { presenceAuthority } from './helpers/directory-presence';

// Memory pasted in place, on the real owner object: the paste is kept as the owner's own file, its fact wakes a run Waldo
// starts, and that run reads it with read_import and keeps what it judges worth keeping with import_memories. The paste is the
// owner's own import, so reading it restricts nothing; what Waldo keeps from another assistant's memory is Waldo's read. Every
// id and value is synthetic.
type Call = Readonly<{ name: string; arguments: string }>;
const model = vi.hoisted(() => ({ script: [] as Call[], requests: [] as string[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    const reply = (call?: Call) => ({ ok: true as const, data: { model: request.request.model, text: call ? '' : 'Done.', ...(call ? { tool_calls: [{ call_id: `c${model.requests.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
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

const OWNER_ID = '00000000-0000-4000-8000-0000000000e6';
const NAME = 'memory-import-loop';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T10:00:00Z`);
const PASTED = '## About me\n\nI run a small design studio in Pune.\n\n## Routines\n\nI keep mornings for deep work.';
let mapping: Record<string, unknown> = {};

beforeEach(() => {
  model.script = []; model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'workspace_owner_binding') return Response.json(mapping);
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

describe('memory pasted in place wakes a run that reads it and keeps what matters', () => {
  it('the paste is kept as the owner\'s file, its fact arms a run, and the run reads it and keeps a claim as Waldo\'s read', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(NAME)), async (_instance, state) => {
      claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
      state.storage.kv.put('do_name', NAME); state.storage.kv.put('app_subject', String(appSubjectFor(NAME)));
      state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
      mapping = { owner_id: OWNER_ID, environment: 'fixture', namespace: 'fixture-owner-namespace', do_name: NAME, do_id: state.id.toString(), state_version: 0, mapping_version: 1 };
      const bytes = new Map<string, Uint8Array>();
      const fixtureEnv = { ...env, ...directory, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined,
        WALDO_TOOL_LOADER: 'harness', WALDO_FILE_TOOLS: '1', WALDO_ENVIRONMENT: 'fixture', WALDO_OWNER_DO_NAMESPACE: 'fixture-owner-namespace',
        ARTIFACTS: {
          put: async (key: string, value: Uint8Array) => { bytes.set(key, value.slice()); return null; },
          get: async (key: string) => { const value = bytes.get(key); return value ? { arrayBuffer: async () => value.slice().buffer } : null; },
          delete: async (key: string) => { bytes.delete(key); },
        } as unknown as R2Bucket };
      const owner = new OwnerDO(state, fixtureEnv);
      try {
        const keep = uploadKeeper(() => workspaceOwnerHost(fixtureEnv, state.storage, state.id.toString(), NAME), NAME);
        const append = (facts: readonly InboxFactInput[]) => (owner as unknown as { appendFacts(facts: readonly InboxFactInput[]): Promise<number> }).appendFacts(facts);
        const kept = await keepMemoryText({ now: Date.now, keep, appendFacts: append }, 'paste-0001', 'chatgpt', PASTED);
        if (kept.status !== 'kept') throw new Error(`expected the paste kept, got ${kept.status}`);

        vi.setSystemTime(NOW + 10 * 60_000);
        model.script = [
          { name: 'read_import', arguments: JSON.stringify({ source: 'chatgpt', file_id: kept.file_id, revision: kept.revision, conversation_ids: ['document'] }) },
          { name: 'import_memories', arguments: JSON.stringify({ source: 'chatgpt', file_id: kept.file_id, revision: kept.revision, claims: [
            { kind: 'fact', text: 'Runs a small design studio in Pune', evidence_quote: 'I run a small design studio in Pune', conversation_id: 'document' }] }) },
          endRunCall(nothingToSend('kept what the owner\'s ChatGPT memory says')),
        ];
        await state.storage.deleteAlarm();
        await owner.alarm();

        expect(model.script).toEqual([]);
        const loopRun = model.requests.find(sent => sent.includes('This run:')) ?? '';
        expect(loopRun).toContain(`read_import (source chatgpt, file_id ${kept.file_id}, revision ${kept.revision})`);
        // The run was handed the paste and the claim was kept, as Waldo's read labelled with where it came from.
        expect(model.requests.some(sent => sent.includes('I run a small design studio in Pune'))).toBe(true);
        expect(claimStore(state.storage.sql).claims().find(claim => claim.text === 'Runs a small design studio in Pune'))
          .toMatchObject({ origin: 'agent', source: 'inferred', evidence: 'the owner in their ChatGPT memory: "I run a small design studio in Pune"' });
      } finally { await state.storage.deleteAlarm(); }
    });
  });
});
