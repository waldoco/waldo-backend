// An iMessage chain compacts as the app's does: after the owner's turns on it, the oldest part is summarised into one row
// the next turn reads first, admitted again through the binding the turn ran under. Through the signed bridge, the owner DO
// and a scripted model; synthetic owner text throughout.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { consoleAccess } from '../src/channels/console';
import { routerSignature } from '../src/identity/owner-directory';
import { buildTextReply, iMessageBridgeName, type IMessageTurnHandoff } from '../src/channels/imessage/bridge-do';
import { IMessageOwnerInbox } from '../src/channels/imessage/owner-inbox';
import { COMPACTION, COMPACTION_INSTRUCTION } from '../src/conversation/compaction';
import { fixtureDirectory, type FixtureOwner } from './helpers/imessage-fixture-directory';
import { SimulatedHost } from './helpers/imessage-sim-host';

const SUMMARY = 'Earlier: the owner planned a Lisbon offsite and asked about venues.';
const proof = vi.hoisted(() => ({ compactions: 0, inputs: [] as string[] }));
vi.mock('openai', () => ({ default: class { responses = { create: async (input: any) => {
  const format = input.text?.format?.name;
  const summarising = typeof input.instructions === 'string' && input.instructions.startsWith('Summarise');
  if (summarising) proof.compactions += 1; else if (!format) proof.inputs.push(JSON.stringify(input.input ?? ''));
  if (format === 'progress_note') return { id: 'scripted', output: [], output_text: JSON.stringify({ note: null }), usage: { input_tokens: 1, output_tokens: 1 } };
  const text = summarising ? 'Earlier: the owner planned a Lisbon offsite and asked about venues.' : format === 'claim_ops' ? '{"add":[],"seen":[],"confirm":[],"dismiss":[],"forget_claims":[],"forget_nodes":[],"forget_topic":null}' : format ? '{}' : 'Noted.';
  return { id: 'scripted', output: [], output_text: text, usage: { input_tokens: 1, output_tokens: 1 } };
} }; } }));

const defaults = { ...COMPACTION };
afterEach(() => { vi.restoreAllMocks(); proof.compactions = 0; proof.inputs = []; Object.assign(COMPACTION, defaults); });

const ORIGIN = 'https://imessage-directory.fixture.invalid', SECRET = 'fictional-imessage-router-secret-0000000000';
const HOST_ORIGIN = 'https://imessage.fixture.invalid';
const SUBJECT = 'owner@example.invalid', CHAT = `iMessage;-;${SUBJECT}`;


async function world() {
  const ownerName = `imsg-replies-${crypto.randomUUID()}`;
  const owners: FixtureOwner[] = [{ do_name: ownerName, owner_id: '10000000-0000-4000-8000-000000000001', state: 'active', state_version: 1, admission_revision: 1 }];
  const fx = fixtureDirectory({ origin: ORIGIN, secret: SECRET, owners, extra: (fn) => {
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
  const address = `2001:db8::${crypto.randomUUID().slice(0, 4)}`;
  const call = (request: Request) => {
    if (!request.headers.has('cf-connecting-ip')) request.headers.set('cf-connecting-ip', address);
    return worker.fetch(request, env, ctx);
  };
  const action = (name: string, fields: Record<string, string> = {}) => {
    const form = new FormData(); form.set('action', name); form.set('csrf', csrf);
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    return call(new Request(`${HOST_ORIGIN}/console/action`, { method: 'POST', body: form, headers: { cookie, origin: HOST_ORIGIN }, redirect: 'manual' }));
  };
  const host = new SimulatedHost(call, HOST_ORIGIN);
  const bridgeStub = () => env.IMESSAGE_BRIDGE_DO!.get(env.IMESSAGE_BRIDGE_DO!.idFromName(iMessageBridgeName('test', host.bridgeId, host.accountId)));
  const settle = async () => { while (pending.length) await pending.shift(); };
  const pump = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) { await runDurableObjectAlarm(bridgeStub()); await settle(); await runDurableObjectAlarm(ownerStub); await settle(); }
  };
  const activate = async () => {
    const code = (await (await action('imessage.pair')).text()).split('\n')[0]!;
    expect((await host.redeem(code)).status).toBe(200);
    const challenge = (await (await action('imessage.verify', { id: host.bridgeId, subject: SUBJECT, chat: CHAT })).text()).split('\n')[0]!;
    expect((await host.send(host.message(challenge))).status).toBe(200);
    expect((await action('imessage.activate', { id: host.bridgeId, subject: SUBJECT, chat: CHAT })).status).toBe(303);
    expect((await host.heartbeat()).status).toBe(200);
    expect((await host.capabilities()).status).toBe(200);
  };
  // The owner writes (replying to `replyTo` when given), Waldo's reply reaches the host and the host reports it sent.
  const exchange = async (text: string, replyTo?: string): Promise<string> => {
    expect((await host.send({ ...host.message(text), ...(replyTo ? { replyToGuid: replyTo } : {}) })).status).toBe(200);
    await pump();
    const { delivery } = await host.pull();
    const result = await host.execute(delivery!);
    expect((await host.postResult(delivery!, result)).status).toBe(200);
    await pump(2);
    if (result.state !== 'local_recorded') throw new Error(`reply not sent: ${result.state}`);
    return result.messageGuid;
  };
  // A send recorded on the bridge as delivered: Waldo's message `guid`, to `ownerDoName` in `chatGuid`.
  const seed = (binding: IMessageTurnHandoff['binding'], guid: string, ownerDoName: string, chatGuid: string, text: string) => runInDurableObject(bridgeStub(), async (_i, state) => {
    const commandId = `seeded-${guid}`, command = buildTextReply({ ...binding, chatGuid }, commandId, text);
    const result = { version: 1, commandId, target: command.target, state: 'local_recorded', messageGuid: guid, evidence: { kind: 'local_database', reference: 'seeded' } };
    state.storage.sql.exec("INSERT INTO deliveries(delivery_id,command_id,command_digest,body,headers,commitment,state,attempt,result,created_at,owner_do,reply_ref,reported) VALUES(?,?,?,?,?,?,'resulted',1,?,?,?,?,1)",
      `delivery-${guid}`, commandId, 'seeded-digest', JSON.stringify(command), '{}', '{}', JSON.stringify(result), Date.now(), ownerDoName, `reply:seeded-${guid}`);
    state.storage.sql.exec("INSERT INTO sent_messages(message_guid,command_id,state) VALUES(?,?,'local_recorded')", guid, commandId);
  });
  // Resolves once the bridge has handed every event it holds to the owner, so none is still on its way when a turn runs on.
  const untilHanded = async () => {
    const pendingEvents = () => runInDurableObject(bridgeStub(), async (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events WHERE state = 'pending'").one().n);
    for (let polls = 0; polls < 100 && await pendingEvents() > 0; polls++) await new Promise(resolve => setTimeout(resolve, 20));
  };
  const firstRecord = () => runInDurableObject(ownerStub, async (_i, state) => new IMessageOwnerInbox(state.storage).records()[0]!);
  return { ownerStub, bridgeStub, host, pump, activate, exchange, seed, firstRecord, untilHanded };
}

// Each message long enough that a handful outgrow the history budget set on the owner object below.
const note = (n: number) => `Note ${n}: ${'the venue changed again and the caterer needs the final count by Thursday. '.repeat(40)}`;

// Inline after the drain, or in an alarm pass of its own as staging runs it (WALDO_COMPACTION_WAKE=1).
it.each([['0'], ['1']] as const)('with WALDO_COMPACTION_WAKE=%s, a long iMessage chain is compacted after its turns, and the next turn reads the summary first', async (wake) => {
  const { ownerStub, activate, exchange } = await world();
  await activate();
  Object.assign(COMPACTION, { minOwnerRows: 2, minIntervalMs: 0 });
  await runInDurableObject(ownerStub, async (instance) => {
    Object.assign((instance as unknown as { env: Record<string, unknown> }).env, { WALDO_COMPACTION: 'on', WALDO_COMPACTION_WAKE: wake, WALDO_HISTORY_BUDGET_TOKENS: '4286' });
    (instance as unknown as { runtimes: Record<string, unknown> }).runtimes = {};
  });
  for (let n = 0; n < 8; n += 1) await exchange(note(n));
  expect(proof.compactions).toBeGreaterThan(0);
  const rows = await runInDurableObject(ownerStub, async (_instance, state) => [...(await state.storage.list<{ role?: string; modelPayload?: string }>({ prefix: 'canonical-owner-v1:' })).values()]);
  expect(rows.filter(row => row.role === 'compaction').map(row => row.modelPayload)).toContain(SUMMARY);
  await exchange('And the final count?');
  expect(proof.inputs.at(-1)).toContain(SUMMARY);
}, 240_000);

it('with compaction off, an iMessage chain is never summarised', async () => {
  const { activate, exchange } = await world();
  await activate();
  for (let n = 0; n < 4; n += 1) await exchange(note(n));
  expect(proof.compactions).toBe(0);
}, 240_000);
