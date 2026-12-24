import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { traceBook } from '../src/channels/harness';
import { FINAL_OUTBOX_KEY } from '../src/channels/telegram-final-outbox';
import { inboxStore } from '../src/inbox/store';
import { senderNote } from '../src/inbox/sender-note';
import { claimStore } from '../src/memory/claims';
import { memoryFiles } from '../src/memory/memory-files';
import { OWNER_NOTE_PASS, PEOPLE_PASS_DELAY_MS, PEOPLE_PASS_ID } from '../src/memory/owner-note';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { loopJobs } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';
import { endRunCall, nothingToSend } from './helpers/run-end';

// What Waldo knows of the owner, through the real owner object: every run Waldo starts ends with the note pass, which brings
// the profile up to date with memory_files alone; a chat exchange reaches it as the chat fact the next run reads; a
// correction becomes a standing preference and a People ring the next mail run shows; and the one-time people pass reads
// sent mail and the calendar, proposes rings and asks the owner once. Synthetic owner text and people throughout.
type Call = Readonly<{ name: string; arguments: string }>;
type Request = import('../src/llm/provider').LLMGatewayRequest['request'];
const model = vi.hoisted(() => ({ script: [] as { name: string; arguments: string }[], notes: [] as string[], silent: false, requests: [] as string[], passes: [] as Request[] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const { OWNER_NOTE_PASS: PASS } = await import('../src/memory/owner-note');
  const { OpenAIResponsesAdapter } = await import('../src/llm/openai');
  const silent = new OpenAIResponsesAdapter({ apiKey: 'synthetic-fixture', client: { responses: { create: async () => ({ id: 'r', status: 'completed', output_text: '', output: [{ type: 'reasoning', summary: [] }], usage: { input_tokens: 1, output_tokens: 1 } }) } } as never });
  const gateway = { async complete(request: import('../src/llm/provider').LLMGatewayRequest) {
    const sent = JSON.stringify(request);
    const reply = (call?: Call) => ({ ok: true as const, data: { model: request.request.model, text: call ? '' : 'Done.', ...(call ? { tool_calls: [{ call_id: `c${model.requests.length}`, ...call }] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } });
    if (request.request.response_format) return reply();
    // The note pass: one write of the profile at the revision its brief shows, when the script has one.
    if (JSON.stringify(request.request.system ?? '').includes(JSON.stringify(PASS).slice(1, 60))) {
      model.passes.push(request.request);
      const content = !request.request.tool_turns?.length ? model.notes.shift() : undefined;
      if (content === undefined) return model.silent ? silent.complete(request) : reply();
      const revision = Number(/<profile revision=\\?"(\d+)/.exec(JSON.stringify(request.request.messages))?.[1] ?? 0);
      return reply({ name: 'memory_files', arguments: JSON.stringify({ command: 'write', path: 'profile', read_revision: revision, content, reason: 'what the run showed' }) });
    }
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

const OWNER_ID = '5d7e9f10-2b3c-4d5e-8f60-71829a0b1c2d';
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const google = { GOOGLE_CLIENT_ID: 'synthetic-client', GOOGLE_CLIENT_SECRET: 'synthetic-secret', WALDO_OAUTH_STATE_SECRET: 'synthetic-state-secret' };
const MAIL_AND_CALENDAR = ['calendar.events', 'gmail.readonly', 'gmail.send', 'gmail.compose', 'contacts.readonly', 'contacts.other.readonly'].map(scope => `https://www.googleapis.com/auth/${scope}`);
const DAY = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse(`${DAY}T09:00:00Z`);
const PRIYA = 'priya@example.test';
// What the connector-proxy edge answers: the owner's sent mail and a recurring one-to-one, both with Priya.
const EDGE: Record<string, unknown> = {
  mailPage: { messages: [{ id: 'm1', thread_id: 't1', from: 'Owner <owner@example.test>', to: `Priya Nair <${PRIYA}>`, subject: 'Board deck, final pass', snippet: 'Here is the last version', at: new Date(NOW - 86_400_000).toISOString(), labels: ['SENT'] }], next_page_token: null, result_size_estimate: 1 },
  calendarPage: { events: [{ id: 'e1', title: 'Priya / owner weekly 1:1', start: new Date(NOW - 3 * 86_400_000).toISOString(), end: new Date(NOW - 3 * 86_400_000 + 1_800_000).toISOString(), all_day: false, attendees: 2, attendee_emails: [PRIYA], attendee_names: ['Priya Nair'] }],
    next_page_token: null, fetched_count: 1, account: { connection_id: 'conn-a', email: 'owner@example.test' }, observed_at: new Date(NOW).toISOString() },
};

beforeEach(() => {
  model.script = []; model.notes = []; model.silent = false; model.requests = []; model.passes = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (url.endsWith('/functions/v1/connector-proxy')) return EDGE[asked.method!] ? Response.json({ data: EDGE[asked.method!] }) : Response.json({ error: { status: 404, message: 'unknown operation' } }, { status: 404 });
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url)?.[1];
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

const chatFact = (id: string, owner: string, waldo: string) => ({ dedupe_key: `chat:${id}`, occurred_at: NOW - 60_000, body: { kind: 'chat' as const, surface: 'app', owner, waldo, refs: ['1', '2'] } });
const mailFact = (id: string, from: string) => ({ dedupe_key: `mail:acct:${id}`, occurred_at: NOW - 30_000, body: { kind: 'mail' as const, account: 'owner@example.test', message_id: id, thread_id: `t-${id}`, history_id: '7', from, subject: 'Term sheet redlines', first_lines: 'Can you look before 3?', labels: ['INBOX'] } });

type Owner = Readonly<{ state: DurableObjectState; alarm(): Promise<void>; profile(): string; arm(id: string, note: string, due?: number): Promise<void> }>;
const inOwner = (name: string, work: (owner: Owner) => Promise<void>) => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
  claimStore(state.storage.sql); ensureSchema(state.storage); traceBook(state.storage.sql);
  state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
  state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
  await state.storage.put('origin', 'https://fixture.invalid');
  const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
  const owner = new OwnerDO(state, { ...env, ...directory, ...google, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined, TELEGRAM_BOT_TOKEN: undefined,
    PEOPLE_MAP: '1', WALDO_TOOL_LOADER: 'harness' });
  try {
    await work({ state, alarm: async () => { await state.storage.deleteAlarm(); await owner.alarm(); },
      profile: () => memoryFiles(state.storage.sql).read('profile').lines.map(line => line.text).join('\n'),
      arm: async (id, note, due = Date.now() - 1_000) => { await jobs.arm({ id, kind: 'follow_up', due_at: due, note, set_by: 'model' }); } });
  } finally { await state.storage.deleteAlarm(); }
});
const loopRuns = () => model.requests.filter(sent => sent.includes('This run:'));
const hops = (state: DurableObjectState, hop: string) => state.storage.sql.exec<{ ok: number }>('SELECT ok FROM trace_log WHERE hop = ?', hop).toArray().map(row => row.ok);
// A person the owner's memory already holds, with the address mail from them comes from.
const person = (sql: SqlStorage, name: string, relation: string, address: string): number => {
  const store = claimStore(sql), at = new Date(NOW - 86_400_000).toISOString();
  store.add({ kind: 'fact', text: `${name} is the owner's ${relation}`, source: 'stated', evidence: `${name} is my ${relation}`, origin: 'owner' }, at);
  return store.people.link(store.lastClaimId(), [{ name, role: 'subject', relation, addresses: [address] }], at)[0]!;
};

describe('the note of what Waldo knows of the owner', () => {
  it('a chat exchange reaches the next run as a fact, the run ends with the profile brought up to date, and the run after starts from it', async () => {
    await inOwner('owner-note-chat', async ({ state, alarm, profile, arm }) => {
      inboxStore(state.storage.sql, Date.now).append(chatFact('app-1', 'I fly to Pune on Friday for the investor meeting and the deck is not done.', 'Then the deck comes first today. Want me to block two hours this afternoon?'));
      await arm('follow_up:first', 'Look at what came in.');
      model.script = [endRunCall(nothingToSend('the owner has what they need'))];
      model.notes = ['On their mind: the Pune investor meeting on Friday; the deck is not done yet.'];
      await alarm();
      expect(model.script).toEqual([]);
      expect(profile()).toContain('the Pune investor meeting on Friday');
      expect(memoryFiles(state.storage.sql).read('profile')).toMatchObject({ revision: 1, written_by: 'waldo' });
      // The pass reads the run (the owner's words in the chat fact among what it was shown) with memory_files as its one tool.
      const pass = model.passes[0]!;
      expect(pass.tools?.map(tool => tool.name)).toEqual(['memory_files']);
      expect(JSON.stringify(pass.messages)).toContain('I fly to Pune on Friday');
      expect(JSON.stringify(pass.messages)).toContain('the owner has what they need');
      expect(hops(state, 'owner_note')).toEqual([1]);

      // The next run starts with the profile as the pass left it; a pass with nothing to change writes nothing.
      await arm('follow_up:second', 'Check in on the deck.');
      model.script = [endRunCall(nothingToSend('nothing new'))];
      await alarm();
      expect(loopRuns().at(-1)).toContain('the Pune investor meeting on Friday');
      expect(memoryFiles(state.storage.sql).read('profile').revision).toBe(1);
      expect(hops(state, 'owner_note')).toEqual([1, 1]);
    });
  });

  it.each([[['Waiting on the deck from Priya.']], [[]]] as const)('a pass that ends without a word is done, not failed, whether it saved something (%j) or had nothing to save', async (notes) => {
    await inOwner(`owner-note-silent-${notes.length}`, async ({ state, alarm, arm, profile }) => {
      model.notes = [...notes]; model.silent = true;
      model.script = [endRunCall(nothingToSend('nothing new'))];
      await arm('check-deck', 'Check whether the deck went out.');
      await alarm();
      expect(model.passes).toHaveLength(notes.length + 1);
      expect(hops(state, 'owner_note')).toEqual([1]);
      if (notes[0]) expect(profile()).toContain(notes[0]);
    });
  });

  it('a correction becomes a standing preference and a People ring, and the next mail run shows the sender as inner', async () => {
    await inOwner('owner-note-correction', async ({ state, alarm, profile, arm }) => {
      const priya = person(state.storage.sql, 'Priya Nair', 'co-founder', PRIYA);
      const sam = person(state.storage.sql, 'Sam Ortiz', 'accountant', 'sam@example.test');
      // The owner set Sam's ring in the app: Waldo's read never moves it.
      claimStore(state.storage.sql).people.setRing(sam, 'close', new Date(NOW).toISOString());
      inboxStore(state.storage.sql, Date.now).append(chatFact('app-2', 'You should have told me about Priya\'s mail, it sat there for 40 minutes.', 'You are right, I missed it. I will tell you as soon as she writes.'));
      await arm('follow_up:correction', 'Look at what came in.');
      model.script = [
        { name: 'remember', arguments: JSON.stringify({ kind: 'preference', text: 'Tell the owner at once when Priya Nair writes.', evidence_quote: 'You should have told me about Priya\'s mail', people: [{ ref: priya, role: 'subject', ring: 'inner' }] }) },
        { name: 'remember', arguments: JSON.stringify({ kind: 'fact', text: 'Sam Ortiz handles the owner\'s accounts.', evidence_quote: 'accounts', people: [{ ref: sam, role: 'subject', ring: 'inner' }] }) },
        endRunCall(nothingToSend('the correction is kept')),
      ];
      model.notes = ['Standing: tell the owner at once when Priya Nair writes (they corrected me after her mail waited 40 minutes).\nPeople who matter: Priya Nair, co-founder.'];
      await alarm();
      expect(model.script).toEqual([]);
      expect(profile()).toContain('tell the owner at once when Priya Nair writes');
      const people = claimStore(state.storage.sql).people;
      expect(people.person(priya)).toMatchObject({ ring: 'inner', ring_by: 'model' });
      expect(people.person(sam)).toMatchObject({ ring: 'close', ring_by: 'owner' });
      expect(senderNote(state.storage.sql)(`Priya Nair <${PRIYA}>`, '')).toContain('inner');

      // Her next mail reaches the run with the ring beside her name.
      inboxStore(state.storage.sql, Date.now).append(mailFact('m-priya', `Priya Nair <${PRIYA}>`));
      await arm('follow_up:mail', 'Look at the new mail.');
      model.script = [endRunCall(nothingToSend('told elsewhere'))];
      await alarm();
      expect(loopRuns().at(-1)).toContain('in People as Priya Nair (inner, co-founder)');
    });
  });

  it('the people pass is armed once, reads sent mail and the calendar, proposes rings and asks the owner once', async () => {
    await inOwner('owner-note-people-pass', async ({ state, alarm }) => {
      await state.storage.put('google:accounts', [{ id: 'conn-a', email: 'owner@example.test', scopes: MAIL_AND_CALENDAR }]);
      const priya = person(state.storage.sql, 'Priya Nair', 'co-founder', PRIYA);
      await alarm();
      const jobs = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, productionDeps()), Date.now);
      expect(jobs.get(PEOPLE_PASS_ID)).toMatchObject({ status: 'armed', due_at: NOW + PEOPLE_PASS_DELAY_MS, set_by: 'baseline' });

      const ask = 'From your sent mail and your calendar, Priya Nair looks like the person you work with most. Is she your inner circle, and who else is? It helps me know whose mail and meetings come first.';
      vi.setSystemTime(NOW + PEOPLE_PASS_DELAY_MS + 60_000);
      model.script = [
        { name: 'search_communication', arguments: JSON.stringify({ query: 'in:sent newer_than:30d' }) },
        { name: 'query_calendar', arguments: JSON.stringify({ date_range: { from: new Date(NOW - 14 * 86_400_000).toISOString(), to: new Date(NOW).toISOString() } }) },
        { name: 'remember', arguments: JSON.stringify({ kind: 'fact', text: 'Priya Nair is who the owner writes to and meets most: sent mail and a weekly one-to-one.', evidence_quote: 'Priya / owner weekly 1:1', people: [{ ref: priya, role: 'subject', ring: 'inner' }] }) },
        endRunCall({ outcome: 'ask_owner', reason: 'confirm the inner circle once', message: ask }),
      ];
      model.notes = ['People who matter: Priya Nair, co-founder: sent mail and a weekly one-to-one (asked the owner to confirm).'];
      await alarm();
      expect(model.script).toEqual([]);
      const run = loopRuns().find(sent => sent.includes('People pass, once')) ?? '';
      expect(run).toContain('in:sent');
      // The evidence reached the run: who the owner's sent mail went to, and who is in the one-to-one.
      expect(loopRuns().join('\n')).toContain(`Priya Nair <${PRIYA}>`);
      expect(loopRuns().join('\n')).toContain('Priya / owner weekly 1:1');
      expect(claimStore(state.storage.sql).people.person(priya)).toMatchObject({ ring: 'inner', ring_by: 'model' });
      const asked = (state.storage.kv.get<{ payload: { text: string } }[]>(FINAL_OUTBOX_KEY) ?? []).filter(record => record.payload.text.includes('whose mail and meetings come first'));
      expect(asked).toHaveLength(1);
      expect(jobs.get(PEOPLE_PASS_ID)?.status).toBe('done');

      // A later pass seeds again and never brings it back.
      vi.setSystemTime(NOW + 2 * 86_400_000);
      model.script = [endRunCall(nothingToSend('nothing new'))];
      await alarm();
      expect(jobs.get(PEOPLE_PASS_ID)?.status).toBe('done');
      expect(jobs.upcoming(200).some(job => job.id === PEOPLE_PASS_ID)).toBe(false);
    });
  });
});

it('the pass is told the job: keep capacity matched to load, and ask about what is not known yet, saying why', () => {
  expect(OWNER_NOTE_PASS).toContain('keep their capacity matched to their load');
  expect(OWNER_NOTE_PASS).toContain('saying why it helps');
});
