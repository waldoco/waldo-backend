import { ownerTyped } from './helpers/owner-typed';
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { WALDO_CHAT_MODEL, type ConnectIntent, type LLMToolCall } from '@waldo/contracts';
import { ownerBrowserRuntime } from '../src/channels/owner-browser-runtime';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { TurnLogEntry } from '../src/channels/owner-turn-types';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { eligibleHandlers, offeredHandlers, servedHere } from '../src/tools/eligibility';
import { browseActHandler, browsePageHandler } from '../src/tools/live/browser';
import { readDriveHandler } from '../src/tools/live/drive';
import { connectServiceHandler, googleHandlers, type GoogleAccess } from '../src/tools/live/google';
import { callMcpToolHandler, readMcpToolHandler } from '../src/tools/live/mcp';
import { registerCommonBrowserSdk } from '../src/channels/common-staging-registration';

type Account = Readonly<{ id: string; email: string; error: string | null; calendar: boolean; mail: boolean; tasks: boolean }>;
const clock = { timezone: 'UTC', now: () => new Date('2026-10-10T09:00:00Z') };
const desk = { propose: async () => 'proposal', proposeSendEmail: async () => 'proposal', record: () => undefined };
const CALENDAR = ['propose_calendar_change', 'query_availability', 'query_calendar'];
const MAIL = ['draft_email', 'get_communication', 'read_thread', 'search_communication', 'send_email'];
const account = (features: Partial<Account> = {}): Account => ({ id: 'acct-1', email: 'owner@example.test', error: null, calendar: true, mail: true, tasks: true, ...features });

const turn = async (name: string, accounts: () => readonly Account[] | Promise<readonly Account[]>, script: (round: number) => readonly LLMToolCall[] | undefined) => {
  const offered: (readonly string[] | undefined)[] = [];
  const definitions: string[] = [];
  const systems: string[] = [];
  const results: string[] = [];
  // The connection fact is current for the turn, so it rides the owner's message; the rule for it is in the system prompt.
  const told: string[] = [];
  const offers: ConnectIntent[] = [];
  const logs: TurnLogEntry[] = [];
  const google: GoogleAccess = { client: async () => null, state: async () => accounts() };
  const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
    const calls = script(offered.length);
    offered.push(request.tools?.map(tool => tool.name));
    definitions.push(JSON.stringify(request.tools));
    systems.push(request.system ?? '');
    for (const turn of request.tool_turns ?? []) results.push(`${turn.call.name}: ${turn.output}`);
    told.push(String(request.messages.at(-1)?.content ?? ''));
    return { ok: true, data: { model: request.model, text: calls ? '' : 'Done.', ...(calls ? { tool_calls: [...calls] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 1 } };
  } };
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async () => {
    const args: Parameters<typeof createOwnerResponder> = ['fixture'];
    args[3] = entry => { logs.push(entry); }; args[4] = clock;
    args[5] = [...googleHandlers(google, desk, clock), connectServiceHandler(google)] as never;
    args[6] = WALDO_CHAT_MODEL; args[9] = async intent => { offers.push(intent); return true; }; args[10] = gateway;
    await createOwnerResponder(...args).respond(ownerTyped({ traceId: `${name}-1`, conversationRef: 'telegram-42', surface: 'telegram', text: 'what is on my calendar today?', memoryWrites: false }), (_hop, work) => work());
  });
  return { offered, definitions, systems, results, told, offers, logs };
};
const call = (name: string, args: object): LLMToolCall => ({ call_id: `call-${name}`, name, arguments: JSON.stringify(args) });

// One catalogue for every owner: what is connected changes what a call does, not what a run is shown, so every owner's
// tools and system head are the same bytes and share one cached prefix.
it('owners with and without Google are offered the same tools and the same system head', async () => {
  const none = await turn('eligibility-same-none', () => [], () => undefined);
  const all = await turn('eligibility-same-all', () => [account()], () => undefined);
  for (const name of [...CALENDAR, ...MAIL, 'get_tasks', 'connect_service']) expect(none.offered[0], name).toContain(name);
  expect(none.definitions[0]).toBe(all.definitions[0]);
  expect(none.systems[0]).toBe(all.systems[0]);
  expect(none.told[0]).toContain('Google features not connected for this owner: calendar, mail, tasks.');
  expect(none.logs.find(entry => entry.hop === 'tool_eligibility')!.detail).toBe('not_connected=9 not_configured=0 check_failed=0');
});

it('a call to a tool whose service is not connected is refused with what is missing and sends no button; connect_service sends it', async () => {
  const { results, offers, systems, told, logs } = await turn('eligibility-none', () => [], round => round === 0 ? [call('query_calendar', {})] : round === 1 ? [call('connect_service', { service: 'google' })] : undefined);
  expect(results.find(line => line.startsWith('query_calendar:'))).toContain('Google (calendar) is not connected.');
  expect(offers).toEqual([expect.objectContaining({ status: 'auth_required', service: 'google', reason: 'not_connected' })]);
  expect(told[0]).toContain('Google features not connected for this owner: calendar, mail, tasks.');
  expect(systems[0]).not.toContain('Google features not connected for this owner');
  expect(systems[0]).toContain('If the owner asks for one, call connect_service with that feature');
  const shape = logs.find(entry => entry.hop === 'llm_reply')!.shape!;
  const { skill_procedures: procedures = 0, ...joined } = shape.context!.system_sections!;
  expect(shape.context!.context_sections!.connections).toBeGreaterThan(0);
  expect(Object.values(joined).reduce((sum, bytes) => sum + bytes, 0) + 2 * (Object.values(joined).length - 1) + procedures).toBe(shape.system_bytes);
});

it('a calendar-only grant: a mail call is refused for the missing grant, and connect_service offers the mail feature', async () => {
  const { results, told, offers } = await turn('eligibility-calendar', () => [account({ mail: false, tasks: false })], round => round === 0 ? [call('search_communication', { query: 'invoice' })] : round === 1 ? [call('connect_service', { service: 'google', feature: 'mail' })] : undefined);
  expect(results.find(line => line.startsWith('search_communication:'))).toContain('Google (mail) is not authorized for this account yet.');
  expect(told[0]).toContain('Google features not connected for this owner: mail, tasks.');
  expect(offers.at(-1)).toEqual({ status: 'auth_required', service: 'google', reason: 'scope_missing', feature: 'mail' });
});

it('a service connected mid-turn serves the next call: the check is made again when the tool is called', async () => {
  let connected = false;
  const handler = { name: 'query_calendar', eligible: () => connected ? { ok: true as const } : { ok: false as const, reason: 'not_connected' as const, connect: { status: 'auth_required' as const, service: 'google' as const, reason: 'not_connected' as const, feature: 'calendar' as const } }, handle: async () => ({ ok: true as const, data: 'read', source_taint: 'external' as const }) };
  const [offered] = (await offeredHandlers([handler])).handlers;
  expect(await offered!.handle()).toEqual(expect.objectContaining({ ok: false, code: 'auth_failed' }));
  connected = true;
  expect(await offered!.handle()).toEqual({ ok: true, data: 'read', source_taint: 'external' });
});

it('a failing grant keeps its tools so the call can ask for a reconnect, and an unreadable state keeps every tool', async () => {
  const failing = await turn('eligibility-failing', () => [account({ error: 'invalid_grant' })], () => undefined);
  for (const name of [...CALENDAR, ...MAIL, 'get_tasks']) expect(failing.offered[0], name).toContain(name);
  const broken = await turn('eligibility-unreadable', () => Promise.reject(new Error('storage unavailable')), () => undefined);
  for (const name of [...CALENDAR, ...MAIL, 'get_tasks']) expect(broken.offered[0], name).toContain(name);
  expect(broken.logs.find(entry => entry.hop === 'tool_eligibility')!.detail).toBe('not_connected=0 not_configured=0 check_failed=9');
});

it('deploy configuration decides MCP, browse and Drive eligibility', async () => {
  const verdict = async (handler: { eligible?: () => unknown }) => handler.eligible ? await handler.eligible() : { ok: true };
  const readable = JSON.stringify([{ name: 'drive', url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'google', requires: 'drive', allow_tools: ['search_files'], read_tools: ['search_files'] }]);
  const plain = JSON.stringify([{ name: 'tools', url: 'https://mcp.example.test' }]);
  const missing = { ok: false, reason: 'not_configured' };
  expect(await verdict(callMcpToolHandler(undefined))).toEqual(missing);
  expect(await verdict(callMcpToolHandler(plain))).toEqual({ ok: true });
  expect(await verdict(readMcpToolHandler(readable, undefined, false))).toEqual(missing);
  expect(await verdict(readMcpToolHandler(plain, undefined, true))).toEqual(missing);
  expect(await verdict(readMcpToolHandler(readable, undefined, true))).toEqual({ ok: true });
  expect(await verdict(browsePageHandler(undefined, undefined, undefined))).toEqual(missing);
  expect(await verdict(browsePageHandler('key', 'project', undefined))).toEqual({ ok: true });
  expect(await verdict(browsePageHandler(undefined, undefined, undefined, fetch, { allowBrowserbase: false, cloudflare: (async () => ({})) as never }))).toEqual({ ok: true });
  expect(await verdict(browsePageHandler('key', 'project', undefined, fetch, { allowBrowserbase: false }))).toEqual(missing);
  expect(await verdict(browseActHandler(undefined, undefined, undefined))).toEqual(missing);
  expect(await verdict(browseActHandler('key', 'project', undefined))).toEqual({ ok: true });
  expect(await verdict(readDriveHandler({ client: async () => null }, false))).toEqual(missing);
  expect(await verdict(readDriveHandler({ client: async () => null }, true))).toEqual({ ok: true });
});

it('the owner browser offers browse tools only where its Cloudflare host can serve them, whatever the Browserbase keys say', async () => {
  // The owner holds a Telegram binding on this physical object; browse tools are never offered without one.
  const bound: Record<string, unknown> = { do_name: 'owner', telegram_subject: '81' };
  const storage = { kv: { get: (key: string) => bound[key], put: () => undefined, list: () => [] } } as unknown as DurableObjectStorage;
  const missing = { ok: false, reason: 'not_configured' };
  const runtime = (environment: string, binding = true) => ownerBrowserRuntime({ env: { WALDO_ENVIRONMENT: environment, BROWSERBASE_API_KEY: 'key', BROWSERBASE_PROJECT_ID: 'project', OWNER_DO: { idFromName: (name: string) => ({ toString: () => name === 'owner' ? 'physical' : 'elsewhere' }) }, ...(binding ? { BROWSER: {} } : {}) } as never, storage, actualDoId: 'physical', activeScope: () => undefined });
  expect(await runtime('staging', false).read(browsePageHandler('key', 'project', undefined)).eligible!()).toEqual(missing);
  expect(await runtime('staging', false).act(browseActHandler('key', 'project', undefined)).eligible!()).toEqual(missing);
  registerCommonBrowserSdk(async () => ({}) as never);
  expect(await runtime('production').read(browsePageHandler('key', 'project', undefined)).eligible!()).toEqual(missing);
  expect(await runtime('production').act(browseActHandler('key', 'project', undefined)).eligible!()).toEqual(missing);
  expect(await runtime('staging').read(browsePageHandler(undefined, undefined, undefined)).eligible!()).toEqual({ ok: true });
  expect(await runtime('staging').act(browseActHandler(undefined, undefined, undefined)).eligible!()).toEqual({ ok: true });
});

it('task workers are still offered only what the owner can serve; the owner turn is offered every handler and refuses at the call', async () => {
  const handlers = [
    { name: 'connect_service' },
    { name: 'call_mcp_tool', eligible: () => ({ ok: false as const, reason: 'not_configured' as const }) },
    { name: 'get_communication', eligible: async () => ({ ok: false as const, reason: 'not_connected' as const, connect: { status: 'auth_required' as const, service: 'google' as const, reason: 'not_connected' as const, feature: 'mail' as const } }) },
    { name: 'get_tasks', eligible: () => { throw new Error('unreadable'); } },
  ];
  const { handlers: kept, report } = await eligibleHandlers(handlers);
  expect(kept.map(handler => handler.name)).toEqual(['connect_service', 'get_tasks']);
  expect(report).toEqual({ not_connected: 1, not_configured: 1, check_failed: 1, unconnected: ['mail'] });
  const offered = await offeredHandlers(handlers.map(handler => ({ ...handler, handle: async () => ({ ok: true as const, data: 'ran', source_taint: null }) })));
  expect(offered.handlers.map(handler => handler.name)).toEqual(['connect_service', 'call_mcp_tool', 'get_communication', 'get_tasks']);
  expect(offered.report).toEqual(report);
  const [, mcp, mail, tasks] = offered.handlers;
  expect(await mcp!.handle()).toEqual({ ok: false, code: 'rejected', error: 'This tool is not available on this Waldo or this surface. Do it another way.', source_taint: 'external' });
  expect(await mail!.handle()).toEqual({ ok: false, code: 'auth_failed', error: 'Google (mail) is not connected. If the owner wants it, connect_service gives them the button.', source_taint: 'external' });
  expect(await tasks!.handle()).toEqual({ ok: true, data: 'ran', source_taint: null });
});

// HEY-367: on staging the look's reader was offered read_drive for owners whose Google grant held mail but not Drive, and it
// ended blocked on the first auth_failed. Drive is offered like mail and calendar: only while a connected account holds it.
it('read_drive is offered only while a connected account holds the Drive grant', async () => {
  const drive = (accounts: readonly Readonly<Record<string, unknown>>[]) => readDriveHandler({ client: async () => null, state: async () => accounts as never }, true).eligible!();
  expect(await drive([{ ...account(), drive: false }])).toEqual({ ok: false, reason: 'not_connected', connect: { status: 'auth_required', service: 'google', reason: 'scope_missing', feature: 'drive' } });
  expect(await drive([])).toEqual({ ok: false, reason: 'not_connected', connect: { status: 'auth_required', service: 'google', reason: 'not_connected', feature: 'drive' } });
  expect(await drive([{ ...account(), drive: false }, { ...account({ id: 'acct-2', email: 'work@example.test' }), drive: true }])).toEqual({ ok: true });
  // A Waldo with Drive reads off is not offered it at all, whatever the grant.
  expect(await readDriveHandler({ client: async () => null, state: async () => [{ ...account(), drive: true }] as never }, false).eligible!()).toEqual({ ok: false, reason: 'not_configured' });
});

it('a tool only some surfaces carry is offered on every surface and refused where it is not served', async () => {
  const chart = { name: 'show_chart', handle: async () => ({ ok: true as const, data: 'drawn', source_taint: null }) };
  const [app] = (await offeredHandlers([servedHere(chart, true)])).handlers;
  const [whatsapp] = (await offeredHandlers([servedHere(chart, false)])).handlers;
  expect(await app!.handle()).toEqual({ ok: true, data: 'drawn', source_taint: null });
  expect(await whatsapp!.handle()).toEqual({ ok: false, code: 'rejected', error: 'This tool is not available on this Waldo or this surface. Do it another way.' });
});
