import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appSubjectFor } from '../src/channels/app-api';
import { moveOldNotes, waldoNotesBook } from '../src/channels/waldo-notes';
import { traceBook } from '../src/channels/harness';
import { claimStore } from '../src/memory/claims';
import type { ForgetStore } from '../src/memory/forget-purge';
import { memoryFiles, writeAsWaldo, type MemoryLine } from '../src/memory/memory-files';
import { KNOW_THE_OWNER } from '../src/onboarding/know-the-owner';
import { ensureSchema } from '../src/tracer/schema';
import { presenceAuthority } from './helpers/directory-presence';

// The notes page Waldo kept before the memory files: what it holds that the files never did is copied once into the notes file,
// under a dated heading, when the owner's next turn or run reads the files. Through the real owner object, with a scripted
// model and synthetic text throughout.
const model = vi.hoisted(() => ({ requests: [] as import('../src/llm/provider').LLMGatewayRequest['request'][] }));
vi.mock('../src/channels/telegram-turn', async load => {
  const original = await load<typeof import('../src/channels/telegram-turn')>();
  const gateway = { async complete({ request }: import('../src/llm/provider').LLMGatewayRequest) {
    if (!request.response_format) model.requests.push(request);
    return { ok: true as const, data: { model: request.model, text: request.response_format ? '{}' : 'Noted.', input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  return { ...original, createTelegramResponder: (...args: Parameters<typeof original.createTelegramResponder>) => { args[11] = gateway; return original.createTelegramResponder(...args); } };
});
const { OwnerDO } = await import('../src/channels/owner-do');
type Owner = InstanceType<typeof OwnerDO>;

const OWNER_ID = '9b1c2d3e-4f50-4a61-8b72-0c1d2e3f4a5b';
const NOW = Date.parse('2031-04-09T07:00:00Z');
const directory = { SUPABASE_PROJECT_URL: 'https://directory.fixture.invalid', SUPABASE_PUBLISHABLE_KEY: 'synthetic-publishable', WALDO_ROUTER_HMAC_SECRET: 'synthetic-router-secret' };
const PAGE_AT = '2031-04-08T20:00';

beforeEach(() => {
  model.requests = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const fn = /\/rest\/v1\/rpc\/([a-z_]+)$/.exec(String(input instanceof Request ? input.url : input))?.[1];
    const asked = init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {};
    if (fn === 'common_owner_authority') return presenceAuthority(OWNER_ID, init?.body);
    if (fn === 'app_session_authority') return Response.json({ owner_id: OWNER_ID, do_name: asked.p_do_name, session_hash: asked.p_session_hash, state_version: 0, admission_revision: '1', expires_at: Date.now() + 3_600_000 });
    if (fn === 'owner_runtime_authority') return Response.json({ owner_id: OWNER_ID, auth_user_id: OWNER_ID, do_name: asked.p_do_name, state_version: 1, admission_revision: '5' });
    if (fn === 'health_context_read') return Response.json(null);
    if (fn === 'health_night_read') return Response.json({ night: null });
    return new Response('unexpected', { status: 500 });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

let n = 0;
type World = {
  storage: DurableObjectStorage; sql: SqlStorage; files: ReturnType<typeof memoryFiles>; page: ReturnType<typeof waldoNotesBook>;
  // A fresh owner object over the same storage, as after a deploy or an eviction.
  start(): Owner; says(owner: Owner, text: string): Promise<void>; notes(): readonly MemoryLine[];
};
const inOwner = (work: (world: World) => Promise<void>) => {
  const name = `old-notes-${n += 1}`;
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (instance, state) => {
    vi.spyOn(instance as Owner, 'alarm').mockResolvedValue(undefined);
    const sql = state.storage.sql;
    claimStore(sql); ensureSchema(state.storage); traceBook(sql);
    state.storage.kv.put('do_name', name); state.storage.kv.put('app_subject', String(appSubjectFor(name)));
    state.storage.kv.put('timezone', 'UTC'); state.storage.kv.put('timezone_confirmed', true);
    await state.storage.put('origin', 'https://fixture.invalid');
    const files = memoryFiles(sql);
    const start = () => new OwnerDO(state, { ...env, ...directory, WALDO_TOOL_LOADER: 'harness', TELEGRAM_BOT_TOKEN: undefined, WALDO_OWNER_TELEGRAM_ID: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC' } as never);
    const says = async (owner: Owner, text: string) => {
      const sent = await owner.fetch(new Request('https://telegram-owner/app/v1/chat/main/messages', { method: 'POST', headers: { 'x-waldo-do-name': name, 'x-waldo-app-session-hash': 'd'.repeat(64), 'content-type': 'application/json' },
        body: JSON.stringify({ client_message_id: `client-${crypto.randomUUID()}`, text }) }));
      expect(sent.status).toBe(202);
      const { message_id: id } = await sent.json() as { message_id: string };
      const done = () => state.storage.kv.get<{ state: string }>(`app:inbox-record:${id}`)?.state;
      for (let tries = 0; tries < 500 && done() !== 'completed'; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
      expect(done()).toBe('completed');
    };
    try { await work({ storage: state.storage, sql, files, page: waldoNotesBook(sql), start, says, notes: () => files.read('notes').lines }); } finally { await state.storage.deleteAlarm(); }
  });
};
// An owner whose page was copied when the files began, and whose page was rewritten since.
const seededThenRewritten = async (world: World, later: Readonly<{ text: string; by: 'waldo' | 'owner'; outside: boolean }>) => {
  world.files.insert({ name: 'notes', read_revision: 0, lines: [{ text: 'Watching: the lease reply.', by: 'waldo', outside: false }], written_by: 'waldo', reason: 'seeded from Waldo\'s notes page', run_id: null, at: NOW - 86_400_000 });
  world.page.write({ text: 'Watching: the lease reply.', revision: 0, by: 'waldo', outside: false, at: PAGE_AT });
  world.page.write({ ...later, revision: 1, at: PAGE_AT });
};
const texts = (lines: readonly MemoryLine[]) => lines.map(line => line.text);
const HEADING = /^From the old notes page \(last written 2031-04-08T20:00( at the owner's request)?\), copied here on 2031-04-09\b/;

describe('what the old notes page still holds reaches the notes file', () => {
  it('a rewrite made after the files began is copied under one dated heading, after what the file holds, and the page stays as it was', () => inOwner(async world => {
    await seededThenRewritten(world, { text: `${KNOW_THE_OWNER}\n\nWatching: the lease reply.\nThe lease is signed; watch the deposit.`, by: 'waldo', outside: false });
    const page = world.page.read();
    await world.says(world.start(), 'hello');
    const lines = world.notes();
    const at = lines.findIndex(line => HEADING.test(line.text));
    expect(at).toBeGreaterThan(texts(lines).indexOf('Watching: the lease reply.'));
    // Only the line no file ever held: not the one already copied, and not the standing goal, which the file carries itself.
    expect(lines.slice(at + 1)).toEqual([{ text: 'The lease is signed; watch the deposit.', by: 'waldo', outside: false }]);
    expect(lines[at]).toMatchObject({ by: 'waldo', outside: false });
    expect(world.page.read()).toEqual(page);
  }));

  it('a second turn and a second object start copy nothing more', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'The lease is signed; watch the deposit.', by: 'waldo', outside: false });
    await world.says(world.start(), 'hello');
    const once = world.files.read('notes');
    expect(texts(once.lines)).toContain('The lease is signed; watch the deposit.');
    await world.says(world.start(), 'hello again');
    // Waldo reconciles the copied lines away, and a later start does not bring them back.
    writeAsWaldo(world.files, { name: 'notes', read_revision: once.revision, content: 'Deposit paid.', reason: 'tidied', run_id: null, at: NOW, budgetTokens: 2_000, outside: false });
    await world.says(world.start(), 'and once more');
    expect(texts(world.notes()).filter(text => HEADING.test(text) || text.includes('watch the deposit'))).toEqual([]);
    expect(texts(world.notes())).toContain('Deposit paid.');
  }));

  it('a line Waldo took out of its files is not brought back from the page', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'Watching: the lease reply.', by: 'waldo', outside: false });
    writeAsWaldo(world.files, { name: 'notes', read_revision: 1, content: 'Nothing pending.', reason: 'lease done', run_id: null, at: NOW - 3_600_000, budgetTokens: 2_000, outside: false });
    await world.says(world.start(), 'hello');
    expect(texts(world.notes())).not.toContain('Watching: the lease reply.');
    expect(texts(world.notes()).some(text => HEADING.test(text))).toBe(false);
  }));

  it('lines from a page written after reading other people\'s words arrive marked outside, never as the owner\'s', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'Sam says the venue moved.', by: 'owner', outside: true });
    await world.says(world.start(), 'hello');
    expect(world.notes()).toContainEqual({ text: 'Sam says the venue moved.', by: 'waldo', outside: true });
  }));

  // The mark is the whole page's: Waldo wrote every line of it, at the owner's request.
  it('a page last rewritten at the owner\'s request arrives as Waldo\'s lines, and the heading says the owner asked', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'No calls on Fridays.', by: 'owner', outside: false });
    await world.says(world.start(), 'hello');
    expect(world.notes()).toContainEqual({ text: 'No calls on Fridays.', by: 'waldo', outside: false });
    expect(texts(world.notes()).find(text => HEADING.test(text))).toContain('at the owner\'s request');
  }));

  it('an owner whose files never began gets the page as the notes file, without a heading', () => inOwner(async world => {
    world.page.write({ text: 'Watching: the deck.\nExpect it Friday.', revision: 0, by: 'waldo', outside: true, at: PAGE_AT });
    await world.says(world.start(), 'hello');
    expect(world.files.revisions('notes')[0]!.lines).toEqual([{ text: 'Watching: the deck.', by: 'waldo', outside: true }, { text: 'Expect it Friday.', by: 'waldo', outside: true }]);
    expect(texts(world.notes()).some(text => HEADING.test(text))).toBe(false);
  }));

  it('changes neither the card nor the index: the system text is the one an owner with no page has', async () => {
    const systems: string[] = [];
    for (const rewritten of [false, true]) await inOwner(async world => {
      if (rewritten) await seededThenRewritten(world, { text: 'The lease is signed; watch the deposit.', by: 'waldo', outside: false });
      model.requests = [];
      await world.says(world.start(), 'hello');
      if (rewritten) expect(texts(world.notes())).toContain('The lease is signed; watch the deposit.');
      systems.push(String(model.requests[0]!.system));
    });
    expect(systems[1]).toBe(systems[0]);
    expect(systems[0]).not.toContain('watch the deposit');
  });
});

describe('a forgotten line stays gone', () => {
  const forget = async (owner: Owner, topic: string) => { for (const store of (owner as unknown as { forgetStores(): ForgetStore[] }).forgetStores()) await store.run([topic]); };
  const stored = (sql: SqlStorage) => JSON.stringify([sql.exec('SELECT * FROM waldo_notes').toArray(), sql.exec('SELECT * FROM memory_files').toArray()]);

  it('one whose purge is still under way when the owner next writes is cleared with the page, and never copied', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'Priya Marsh owes the lease reply.\nThe gym is booked.', by: 'waldo', outside: false });
    world.sql.exec("INSERT INTO topic_purge_pending (fingerprint, topic, created_at, scope) VALUES ('f', 'Priya Marsh', '2031-04-09T06:59:00Z', 'everywhere')");
    await world.says(world.start(), 'hello');
    expect(stored(world.sql)).not.toContain('Priya');
    expect(texts(world.notes())).toContain('The gym is booked.');
  }));

  // A forget from the app or the console can run before any turn or run has copied the page.
  it('one forgotten before the first copy takes only itself: the rest of the page reaches the files, and a topic another forget is still clearing does not', () => inOwner(async world => {
    for (const began of [true, false]) {
      const text = 'Priya Marsh owes the lease reply.\nThe gym is booked.\nOmar Lind sends the invoice.';
      world.sql.exec('DROP TABLE IF EXISTS waldo_notes; DROP TABLE IF EXISTS memory_files; DROP TABLE IF EXISTS waldo_notes_moved; DELETE FROM topic_purge_pending');
      world.files = memoryFiles(world.sql); world.page = waldoNotesBook(world.sql);
      if (began) await seededThenRewritten(world, { text, by: 'waldo', outside: false });
      else world.page.write({ text, revision: 0, by: 'waldo', outside: false, at: PAGE_AT });
      const owner = world.start();
      world.sql.exec("INSERT INTO topic_purge_pending (fingerprint, topic, created_at, scope) VALUES ('g', 'Omar Lind', '2031-04-09T06:59:00Z', 'everywhere')");
      await forget(owner, 'Priya Marsh');
      expect(stored(world.sql)).not.toContain('Priya');
      expect(texts(world.files.read('notes').lines)).toContain('The gym is booked.');
      expect(JSON.stringify(world.files.revisions('notes'))).not.toContain('Omar');
    }
  }));

  it('one that names words of the standing goal leaves the goal in the notes file', () => inOwner(async world => {
    world.page.write({ text: `${KNOW_THE_OWNER}\n\nThe calendar invite from Priya is open.`, revision: 0, by: 'waldo', outside: false, at: PAGE_AT });
    const owner = world.start();
    await world.says(owner, 'hello');
    await forget(owner, 'calendar');
    expect(texts(world.notes()).join('\n')).toBe(KNOW_THE_OWNER);
  }));

  it('a copy that runs while the page still holds a line being forgotten leaves that line out', () => inOwner(async world => {
    for (const began of [true, false]) {
      if (began) await seededThenRewritten(world, { text: 'Priya Marsh owes the lease reply.\nThe gym is booked.', by: 'waldo', outside: false });
      else world.sql.exec('DELETE FROM memory_files; DELETE FROM waldo_notes_moved');
      moveOldNotes(world.storage, world.files, () => ['Priya Marsh'], NOW);
      expect(texts(world.notes())).toContain('The gym is booked.');
      expect(JSON.stringify(world.files.revisions('notes'))).not.toContain('Priya');
    }
  }));

  it('a copy that fails part way leaves nothing behind, and the next one copies it all', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'The gym is booked.', by: 'waldo', outside: false });
    const before = stored(world.sql);
    const broken = { ...world.files, insert: (next: Parameters<typeof world.files.insert>[0]) => { world.files.insert(next); throw new Error('stopped'); } } as typeof world.files;
    expect(() => moveOldNotes(world.storage, broken, () => [], NOW)).toThrow('stopped');
    expect(stored(world.sql)).toBe(before);
    moveOldNotes(world.storage, world.files, () => [], NOW);
    moveOldNotes(world.storage, world.files, () => [], NOW + 1);
    expect(texts(world.notes()).filter(text => text === 'The gym is booked.')).toHaveLength(1);
  }));

  it('one forgotten after the copy leaves the page and every revision of the copied lines, and does not return', () => inOwner(async world => {
    await seededThenRewritten(world, { text: 'Priya Marsh owes the lease reply.\nThe gym is booked.', by: 'waldo', outside: false });
    const owner = world.start();
    await world.says(owner, 'hello');
    expect(texts(world.notes())).toContain('Priya Marsh owes the lease reply.');
    await forget(owner, 'Priya Marsh');
    expect(stored(world.sql)).not.toContain('Priya');
    expect(texts(world.notes())).toContain('The gym is booked.');
    await world.says(world.start(), 'hello again');
    expect(stored(world.sql)).not.toContain('Priya');
  }));
});
