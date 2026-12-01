// Every tool the owner object can offer, core and loadable alike, as one catalogue against the model request schema. A
// description over the schema's cap fails every model call that carries the tool, which rolled staging back once; the margin
// makes the next long description fail here, in review. Behaviour guidance belongs in the prompt or a skill, not a description.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { llmToolSchema, toolParameters } from '@waldo/contracts';
import { claimStore } from '../src/memory/claims';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

const { OwnerDO } = await import('../src/channels/owner-do');

const DESCRIPTION_MARGIN = 900;
const OWNER_ID = '7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
// Every switch that adds tools is on, so the catalogue is the widest an owner can have.
const everyTool = { OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined,
  ONE_LOOP: '1', WALDO_FILE_TOOLS: '1', BRAVE_SEARCH_API_KEY: 'synthetic-brave', OWNER_LOOKUP: '1', APP_AGREEMENTS: '1', WALDO_TOOL_LOADER: 'harness', WALDO_RECALL_CHAIN: '1' };

beforeEach(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'assert_channel_presence') return Response.json(true);
    if (fn === 'health_context_read') return Response.json(null);
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it(`every tool the owner can be offered fits the model request schema, its description within ${DESCRIPTION_MARGIN} characters`, () =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('tool-catalogue')), async (_instance, state) => {
    claimStore(state.storage.sql); ensureSchema(state.storage);
    state.storage.kv.put('do_name', 'tool-catalogue');
    const owner = new OwnerDO(state, { ...env, ...directory, ...everyTool } as never);
    try {
      const runtime = (owner as unknown as { setup(channel: string): { ready: Promise<void>; toolHandlers(): readonly { name: string; description: string; schema: never }[]; lookupToolHandlers(): readonly { name: string; description: string; schema: never }[] } }).setup('app');
      await runtime.ready;
      const catalogue = new Map([...runtime.toolHandlers(), ...runtime.lookupToolHandlers()].map(handler => [`${handler.name}\n${handler.description}`, handler]));
      expect(catalogue.size).toBeGreaterThan(40);
      const refused = [...catalogue.values()].flatMap(handler => {
        const definition = llmToolSchema.safeParse({ name: handler.name, description: handler.description, parameters: toolParameters(handler.schema) });
        return definition.success && handler.description.length <= DESCRIPTION_MARGIN ? [] : [`${handler.name}: ${handler.description.length} characters${definition.success ? '' : ', refused by the schema'}`];
      });
      expect(refused).toEqual([]);
    } finally { await state.storage.deleteAlarm(); }
  }));
