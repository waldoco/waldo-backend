// An owner with the app and iMessage, on the one timeline: their iMessage turns join the owner's own chain, the one their app
// turns and Waldo's runs read, so a run sees what they said on iMessage as history. An owner whose only surface is iMessage
// keeps that chat's own chain, which their runs read. Through the signed bridge, the owner DO and a scripted model; synthetic
// owner text throughout.
import { wholePrompt } from './helpers/openai-wire';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { appSubjectFor, ownerPrincipalRef } from '../src/channels/app-api';
import { ownerChainRef } from '../src/context-composer/owner-turn';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { consoleAccess } from '../src/channels/console';
import { routerSignature } from '../src/identity/owner-directory';
import { iMessageBridgeName } from '../src/channels/imessage/bridge-do';
import { fixtureDirectory, type FixtureOwner } from './helpers/imessage-fixture-directory';
import { SimulatedHost } from './helpers/imessage-sim-host';

const proof = vi.hoisted(() => ({ inputs: [] as string[] }));
vi.mock('openai', () => ({ default: class { responses = { create: async (sent: any) => {
  const input: any = wholePrompt(sent);
  const format = input.text?.format?.name;
  if (!format) proof.inputs.push(typeof input.input === 'string' ? input.input : JSON.stringify(input.input ?? ''));
  const text = format === 'claim_ops' ? '{"add":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : format ? (format === 'progress_note' ? JSON.stringify({ note: null }) : '{}') : 'Noted.';
  return { id: 'scripted', output: [], output_text: text, usage: { input_tokens: 1, output_tokens: 1 } };
} }; } }));
afterEach(() => { vi.restoreAllMocks(); proof.inputs = []; });

const ORIGIN = 'https://imessage-directory.fixture.invalid', SECRET = 'fictional-imessage-router-secret-0000000000';
const HOST_ORIGIN = 'https://imessage.fixture.invalid';
const SUBJECT = 'owner@example.invalid', CHAT = `iMessage;-;${SUBJECT}`;
const SAID = 'The offsite moved to Lisbon, second week of May.';

it.each([['has the app too', true], ['has only iMessage', false]] as const)('an owner who %s: their iMessage turn lands on the chain their runs read, and the next run reads it as history', async (_shape, app) => {
  const ownerName = `imsg-chain-${crypto.randomUUID()}`, ownerId = '10000000-0000-4000-8000-000000000001';
  const owners: FixtureOwner[] = [{ do_name: ownerName, owner_id: ownerId, state: 'active', state_version: 1, admission_revision: 1 }];
  const fx = fixtureDirectory({ origin: ORIGIN, secret: SECRET, owners, extra: (fn, asked) => {
    if (fn === 'app_session_authority') return Response.json({ owner_id: ownerId, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: ownerId, auth_user_id: ownerId, do_name: asked.p_do_name, state_version: 1, admission_revision: '1' });
    if (fn === 'console_session_touch' || fn === 'console_session_open' || fn === 'console_session_open_for') return Response.json(true);
    if (fn === 'health_context_read' || fn === 'health_plane' || fn === 'admin_overview') return Response.json(null);
    return null;
  } });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const handled = await fx.fetcher(input as RequestInfo, init);
    if (handled) return handled;
    throw new Error(`forbidden egress ${new URL(String(input instanceof Request ? input.url : input)).origin}`);
  });
  const ownerStub = env.OWNER_DO!.get(env.OWNER_DO!.idFromName(ownerName));
  let session = '', csrf = '';
  await runInDurableObject(ownerStub, async (_i, state) => {
    state.storage.kv.put('do_name', ownerName);
    session = await consoleAccess(state.storage).grant();
    csrf = (await consoleAccess(state.storage).session(session))!.csrf;
  });
  const cookie = `waldo_console=${session}; waldo_owner=${ownerName}.session_fixture.${await routerSignature(SECRET, 0, `cookie.${ownerName}.session_fixture`)}`;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException: () => undefined } as unknown as ExecutionContext;
  const call = (request: Request) => { if (!request.headers.has('cf-connecting-ip')) request.headers.set('cf-connecting-ip', '2001:db8::7'); return worker.fetch(request, env, ctx); };
  const action = (name: string, fields: Record<string, string> = {}) => {
    const form = new FormData(); form.set('action', name); form.set('csrf', csrf);
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    return call(new Request(`${HOST_ORIGIN}/console/action`, { method: 'POST', body: form, headers: { cookie, origin: HOST_ORIGIN }, redirect: 'manual' }));
  };
  const host = new SimulatedHost(call, HOST_ORIGIN);
  const bridgeStub = () => env.IMESSAGE_BRIDGE_DO!.get(env.IMESSAGE_BRIDGE_DO!.idFromName(iMessageBridgeName('test', host.bridgeId, host.accountId)));
  const settle = async () => { while (pending.length) await pending.shift(); };
  const pump = async (rounds = 6) => { for (let i = 0; i < rounds; i++) { await runDurableObjectAlarm(bridgeStub()); await settle(); await runDurableObjectAlarm(ownerStub); await settle(); } };

  const code = (await (await action('imessage.pair')).text()).split('\n')[0]!;
  expect((await host.redeem(code)).status).toBe(200);
  const challenge = (await (await action('imessage.verify', { id: host.bridgeId, subject: SUBJECT, chat: CHAT })).text()).split('\n')[0]!;
  expect((await host.send(host.message(challenge))).status).toBe(200);
  expect((await action('imessage.activate', { id: host.bridgeId, subject: SUBJECT, chat: CHAT })).status).toBe(303);
  expect((await host.heartbeat()).status).toBe(200);
  expect((await host.capabilities()).status).toBe(200);
  await runInDurableObject(ownerStub, async (instance, state) => {
    if (app) state.storage.kv.put('app_subject', String(appSubjectFor(ownerName)));
    Object.assign((instance as unknown as { env: Record<string, unknown> }).env, { WALDO_ONE_TIMELINE: '1' });
    (instance as unknown as { runtimes: Record<string, unknown> }).runtimes = {};
  });

  expect((await host.send(host.message(SAID))).status).toBe(200);
  await pump();
  const { delivery } = await host.pull();
  expect((await host.postResult(delivery!, await host.execute(delivery!))).status).toBe(200);
  await pump(2);
  expect(proof.inputs.at(-1)).toContain(SAID);

  const rows = await runInDurableObject(ownerStub, async (_instance, state) =>
    [...(await state.storage.list<{ chatId?: string; role?: string; modelPayload?: string }>({ prefix: 'canonical-owner-v1:' })).values()]);
  const said = rows.filter(row => row.role === 'user' && row.modelPayload?.includes(SAID));
  expect(said).toHaveLength(1);
  const ownerChain = ownerChainRef('app', ownerPrincipalRef(ownerId));
  if (app) expect(said[0]!.chatId).toBe(ownerChain);
  else expect(said[0]!.chatId).not.toBe(ownerChain);
  // Waldo's answer sits beside it, on the same chain.
  expect(rows.some(row => row.role === 'assistant' && row.chatId === said[0]!.chatId)).toBe(true);

  // A run Waldo starts next reads that exchange as history, before its own message.
  const turns = proof.inputs.length;
  await runInDurableObject(ownerStub, async (_instance, state) => {
    await loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now)
      .arm({ id: 'follow_up:imessage-chain', kind: 'follow_up', due_at: Date.now() - 1_000, note: 'Look in on the offsite.', set_by: 'model' });
  });
  for (let pass = 0; pass < 6 && !proof.inputs.slice(turns).some(input => input.includes('Look in on the offsite.')); pass += 1) {
    await runInDurableObject(ownerStub, async (instance, state) => { await state.storage.deleteAlarm(); await (instance as unknown as { alarm(): Promise<void> }).alarm(); });
    await settle();
  }
  const run = proof.inputs.slice(turns).find(input => input.includes('Look in on the offsite.'));
  expect(run).toBeDefined();
  const items = JSON.parse(run!) as Array<{ role?: string; content?: unknown }>;
  const own = items.findIndex(item => String(item.content ?? '').includes('This run: Look in on the offsite.'));
  expect(own).toBeGreaterThan(0);
  expect(items.slice(0, own).some(item => item.role === 'user' && String(item.content ?? '').includes(SAID))).toBe(true);
}, 240_000);
