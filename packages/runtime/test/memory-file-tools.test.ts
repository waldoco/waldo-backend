import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { memoryFiles } from '../src/memory/memory-files';
import { noteCarriedHealthReads, noteHealthRead } from '../src/memory/memory-file-fence';
import { memoryFilesHandler, ownerStatedTexts } from '../src/memory/memory-file-tools';
import { claimStore } from '../src/memory/claims';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';

// The memory_files tool over the store: Waldo writes its files as its own read; the owner's words become
// owner lines only in their own turn, grounded in their message; a write that carries a value this run read from the health
// plane is refused with the reason, as is a health number in a run over outside content. Synthetic owner text and values.
const AT = Date.parse('2026-11-30T09:00:00Z');
let seq = 0;
const inStore = <T,>(work: (sql: SqlStorage) => T | Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`mf-tools-${seq += 1}`)), async (_i, state) => work(state.storage.sql));
const BUDGETS = { profile: 2000, notes: 2000, constellation: 2000, health: 2000, topic: 2000 };
// The one memory_files tool, called the way the model calls it; read and rewrite name its view and write commands.
const tools = (sql: SqlStorage, stated: readonly string[] = [], budgets = BUDGETS) => {
  const handler = memoryFilesHandler({ files: memoryFiles(sql), budgets: () => budgets, now: () => AT, ownerStated: () => stated });
  type Write = Readonly<{ name: string; read_revision: number; content: string; reason: string; owner_lines?: string[] }>;
  return {
    handler,
    read: { handle: ({ name, revision }: { name: string; revision?: number }) => handler.handle({ command: 'view', path: name, ...(revision ? { revision } : {}) } as never) },
    rewrite: { handle: ({ name, ...rest }: Write, c?: ToolDispatcherContext) => handler.handle({ command: 'write', path: name, ...rest } as never, c) },
  };
};
const ctx = (extra: Partial<ToolDispatcherContext> = {}) => extra as ToolDispatcherContext;
const OWNER_TURN = { ownerMessage: { messageRef: 'm1', receivedAt: AT, ownWordsOnly: true, words: 'Put this in my profile: no meetings before 10.' } } as const;
const write = (content: string, extra: Record<string, unknown> = {}) => ({ name: 'profile' as const, read_revision: 0, content, reason: 'learned', ...extra });

describe('memory file tools', () => {
  it('golden: an empty file reads as revision 0 with its budget; a rewrite lands as revision 1, Waldo\'s own lines', () => inStore(async sql => {
    const { read, rewrite } = tools(sql);
    expect(await read.handle({ name: 'profile' })).toMatchObject({ ok: true, data: { revision: 0, lines: [], budget_tokens: 2000 }, source_taint: null });
    expect(await rewrite.handle(write('Works in product.\nRuns on weekday mornings.'), ctx())).toMatchObject({ ok: true, data: { revision: 1 } });
    expect(await read.handle({ name: 'profile' })).toMatchObject({ ok: true, data: { revision: 1, written_by: 'waldo', lines: [{ by: 'waldo', outside: false }, { by: 'waldo' }] } });
  }));

  it('a file with a line from a run that read outside content reads as outside content', () => inStore(async sql => {
    const { read, rewrite } = tools(sql);
    await rewrite.handle(write('Sam runs the venue booking.'), ctx({ toolArgSourceTaint: 'external' }));
    expect(await read.handle({ name: 'profile' })).toMatchObject({ ok: true, data: { lines: [{ outside: true }] }, source_taint: 'external' });
  }));

  it('a run Waldo started from the owner\'s own text writes its own lines until it reads someone else\'s words', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    const own = { toolArgSourceTaint: 'external', taintOrigins: ['*'], memoryRun: { ownerId: 'o', conversationRef: 'c', runId: 'r', ownText: true } } as never;
    await rewrite.handle(write('Training for a half marathon.'), ctx(own));
    expect(memoryFiles(sql).read('profile').lines).toEqual([{ text: 'Training for a half marathon.', by: 'waldo', outside: false }]);
    const read = { ...(own as object), taintOrigins: ['*', 'mail'] } as never;
    await rewrite.handle(write('Training for a half marathon.\nThe club meets Sundays.', { read_revision: 1 }), ctx(read));
    expect(memoryFiles(sql).read('profile').lines.at(-1)).toEqual({ text: 'The club meets Sundays.', by: 'waldo', outside: true });
  }));

  it('owner lines: only in the owner\'s own untainted turn, and only words from their message', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    const line = 'no meetings before 10.';
    for (const refused of [ctx(), ctx({ ...OWNER_TURN, toolArgSourceTaint: 'external' }), ctx({ ...OWNER_TURN, carriedOutside: true }), ctx({ ownerMessage: { ...OWNER_TURN.ownerMessage, ownWordsOnly: false } })]) {
      expect(await rewrite.handle(write(line, { owner_lines: [line] }), refused)).toMatchObject({ ok: false, code: 'rejected' });
    }
    expect(await rewrite.handle(write('Prefers early calls.', { owner_lines: ['Prefers early calls.'] }), ctx(OWNER_TURN))).toMatchObject({ ok: false, code: 'rejected' });
    expect(memoryFiles(sql).read('profile').revision).toBe(0);
    expect(await rewrite.handle(write(line, { owner_lines: [line] }), ctx(OWNER_TURN))).toMatchObject({ ok: true });
    expect(memoryFiles(sql).read('profile').lines).toEqual([{ text: line, by: 'owner', outside: false }]);
  }));

  it('health fence: a synced HRV value is refused with the reason; "3 meetings" is kept; an owner-stated dated weight is kept', () => inStore(async sql => {
    const run = ctx();
    noteHealthRead(run, 'get_health', { hrv_ms: 58, weight_kg: 74.5, meetings_today: 3 });
    const { rewrite } = tools(sql, ['On 28 Nov the owner said they weighed 74.5 kg.']);
    const refused = await rewrite.handle({ ...write('HRV sat at 58 this week.'), name: 'health' }, run);
    expect(refused).toMatchObject({ ok: false, code: 'rejected' });
    expect((refused as { error: string }).error).toMatch(/line 1 .*health plane/i);
    // The refusal never repeats the reading: tool errors reach the ledger and traces.
    expect((refused as { error: string }).error).not.toMatch(/58/);
    expect(await rewrite.handle({ ...write('3 meetings on Tuesdays.'), name: 'notes' }, run)).toMatchObject({ ok: true });
    expect(await rewrite.handle({ ...write('Weighed 74.5 kg on 28 Nov, in their words.'), name: 'health' }, run)).toMatchObject({ ok: true });
  }));

  it('a health number in a run over outside content is refused, as remember refuses one', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    expect(await rewrite.handle(write('Their resting heart rate was 48 bpm.'), ctx({ toolArgSourceTaint: 'external' }))).toMatchObject({ ok: false, code: 'rejected' });
    expect(await rewrite.handle(write('Their resting heart rate was 48 bpm.'), ctx())).toMatchObject({ ok: true });
  }));

  it('store refusals read as next steps: stale, a dropped owner line, over budget', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    await rewrite.handle(write('no meetings before 10.', { owner_lines: ['no meetings before 10.'] }), ctx(OWNER_TURN));
    expect((await rewrite.handle(write('x'), ctx()) as { error: string }).error).toMatch(/revision 1/);
    expect((await rewrite.handle(write('Something else.', { read_revision: 1 }), ctx()) as { error: string }).error).toMatch(/no meetings before 10\./);
    const long = Array.from({ length: 2000 }, (_, i) => `no meetings before 10. Line ${i} of a very long profile.`).join('\n');
    expect((await rewrite.handle(write(`no meetings before 10.\n${long}`, { read_revision: 1 }), ctx()) as { error: string }).error).toMatch(/condense/i);
  }));

  it('only the owner\'s stated health notes, and their own words this turn, vouch for a number; "58 employees" does not', () => inStore(async sql => {
    const store = claimStore(sql);
    store.add({ kind: 'fact', text: 'Runs a company of 58 employees', source: 'stated', evidence: '"58 employees"', origin: 'owner', source_ref: 'owner, m1' }, '2026-11-20T09:00:00Z');
    store.add({ kind: 'health', text: 'On 28 Nov said they weighed 74.5 kg', source: 'stated', evidence: '"weighed 74.5 kg"', origin: 'owner', source_ref: 'owner, m2' }, '2026-11-28T09:00:00Z');
    const stated = ownerStatedTexts(store.claims());
    expect(stated).toEqual(['On 28 Nov said they weighed 74.5 kg']);
    const run = ctx();
    noteHealthRead(run, 'get_health', { hrv_ms: 58, weight_kg: 74.5 });
    const { rewrite } = tools(sql, stated);
    expect(await rewrite.handle({ ...write('HRV around 58 this week.'), name: 'health' }, run)).toMatchObject({ ok: false });
    // The owner saying it in their own untainted message vouches for it in that turn.
    const said = ctx({ ...run, ownerMessage: { messageRef: 'm3', receivedAt: AT, ownWordsOnly: true, words: 'My HRV was 58 on Monday, note it.' } });
    expect(await rewrite.handle({ ...write('Said their HRV was 58 on Monday.'), name: 'health' }, said)).toMatchObject({ ok: true });
  }));

  it('a refusal to re-read carries the current file, so the model sees what changed without another call', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    await rewrite.handle(write('Sam books the venue.'), ctx({ toolArgSourceTaint: 'external' }));
    const stale = await rewrite.handle(write('Something else.'), ctx());
    expect(stale).toMatchObject({ ok: false, source_taint: 'external' });
    expect((stale as { error: string }).error).toMatch(/<profile revision="1"[\s\S]*\[outside\] "Sam books the venue\."/);
  }));

  it('the owner corrects their own line in their own turn: Pune becomes Mumbai', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    const pune = { ownerMessage: { messageRef: 'm1', receivedAt: AT, ownWordsOnly: true, words: 'Remember: I live in Pune.' } };
    await rewrite.handle(write('I live in Pune.', { owner_lines: ['I live in Pune.'] }), ctx(pune));
    // Waldo on its own cannot drop it.
    expect(await rewrite.handle(write('Lives in Mumbai now.', { read_revision: 1 }), ctx())).toMatchObject({ ok: false });
    const mumbai = { ownerMessage: { messageRef: 'm2', receivedAt: AT, ownWordsOnly: true, words: 'Update that: I moved to Mumbai.' } };
    expect(await rewrite.handle(write('I moved to Mumbai.', { read_revision: 1, owner_lines: ['I moved to Mumbai.'] }), ctx(mumbai))).toMatchObject({ ok: true });
    expect(memoryFiles(sql).read('profile').lines).toEqual([{ text: 'I moved to Mumbai.', by: 'owner', outside: false }]);
  }));

  it('a file whose owner lines alone pass the budget still takes a Waldo rewrite that does not grow it', () => inStore(async sql => {
    const files = memoryFiles(sql);
    const long = Array.from({ length: 60 }, (_, i) => `Owner line ${i} about how they like their week planned.`).join('\n');
    files.insert({ name: 'notes', read_revision: 0, lines: long.split('\n').map(text => ({ text, by: 'owner' as const, outside: false })), written_by: 'owner', reason: 'owner edit', run_id: null, at: AT });
    const { rewrite } = tools(sql, [], { profile: 100, notes: 100, constellation: 100, health: 100, topic: 100 });
    expect(await rewrite.handle({ name: 'notes', read_revision: 1, content: long, reason: 'kept as is' }, ctx())).toMatchObject({ ok: true });
    expect(await rewrite.handle({ name: 'notes', read_revision: 2, content: `${long}\nOne more of Waldo's.`, reason: 'grew' }, ctx())).toMatchObject({ ok: false });
  }));

  it('a topic file is created with its summary, listed in the index, and viewed whole', () => inStore(async sql => {
    const { handler } = tools(sql);
    const made = await handler.handle({ command: 'create', path: 'people/priya-nair.md', content: 'Co-founder.\nWeekly product sync on Wednesdays.', summary: 'Priya Nair, co-founder', reason: 'recurs all week' } as never, ctx());
    expect(made).toMatchObject({ ok: true, data: { path: 'people/priya-nair.md', revision: 1 } });
    expect(await handler.handle({ command: 'view' } as never)).toMatchObject({ ok: true, data: { topics: [{ path: 'people/priya-nair.md', summary: 'Priya Nair, co-founder', revision: 1 }], more_pages: false } });
    expect(await handler.handle({ command: 'view', path: 'people/priya-nair.md' } as never)).toMatchObject({ ok: true, data: { lines: [{ text: 'Co-founder.' }, { text: 'Weekly product sync on Wednesdays.' }], summary: 'Priya Nair, co-founder', retired: false } });
    // A second create on the same path is refused; a write to a topic file that does not exist is too.
    expect(await handler.handle({ command: 'create', path: 'people/priya-nair.md', content: 'x', summary: 's', reason: 'r' } as never, ctx())).toMatchObject({ ok: false });
    expect(await handler.handle({ command: 'write', path: 'people/nobody.md', read_revision: 0, content: 'x', reason: 'r' } as never, ctx())).toMatchObject({ ok: false });
  }));

  it('renaming moves the whole history; retiring drops it from the index and keeps its history', () => inStore(async sql => {
    const { handler } = tools(sql);
    await handler.handle({ command: 'create', path: 'people/sam.md', content: 'Coach.', summary: 'Sam, coach', reason: 'r' } as never, ctx());
    await handler.handle({ command: 'write', path: 'people/sam.md', read_revision: 1, content: 'Strength coach.', reason: 'more' } as never, ctx());
    expect(await handler.handle({ command: 'rename', path: 'people/sam.md', new_path: 'people/sam-okafor.md', read_revision: 2, reason: 'full name' } as never, ctx())).toMatchObject({ ok: true, data: { revision: 3 } });
    expect(await handler.handle({ command: 'view', path: 'people/sam-okafor.md', revision: 1 } as never)).toMatchObject({ ok: true, data: { lines: [{ text: 'Coach.' }] } });
    expect(await handler.handle({ command: 'view', path: 'people/sam.md' } as never)).toMatchObject({ ok: false });
    expect(await handler.handle({ command: 'retire', path: 'people/sam-okafor.md', read_revision: 3, reason: 'season over' } as never, ctx())).toMatchObject({ ok: true, data: { revision: 4 } });
    expect(await handler.handle({ command: 'view' } as never)).toMatchObject({ ok: true, data: { topics: [] } });
    expect(await handler.handle({ command: 'view', path: 'people/sam-okafor.md', revision: 2 } as never)).toMatchObject({ ok: true, data: { lines: [{ text: 'Strength coach.' }] } });
    expect(await handler.handle({ command: 'write', path: 'people/sam-okafor.md', read_revision: 4, content: 'x', reason: 'r' } as never, ctx())).toMatchObject({ ok: false });
  }));

  it('the health fence refuses a synced reading written into health/<thread>.md, in its lines or its summary', () => inStore(async sql => {
    const { handler } = tools(sql);
    const run = ctx();
    noteHealthRead(run, 'get_health', { hrv_ms: 58 });
    expect(await handler.handle({ command: 'create', path: 'health/sleep-before-travel.md', content: 'HRV sat at 58 before each flight.', summary: 'Sleep before travel', reason: 'pattern' } as never, run)).toMatchObject({ ok: false, code: 'rejected' });
    expect(await handler.handle({ command: 'create', path: 'health/sleep-before-travel.md', content: 'Sleeps worse the night before a flight.', summary: 'HRV 58 before travel', reason: 'pattern' } as never, run)).toMatchObject({ ok: false, code: 'rejected' });
    expect(await handler.handle({ command: 'create', path: 'health/sleep-before-travel.md', content: 'Sleeps worse the night before a flight.', summary: 'Sleep before travel', reason: 'pattern' } as never, run)).toMatchObject({ ok: true });
  }));

  it('a reading from an earlier turn, carried in the run\'s history, is refused when written now', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    const run = ctx();
    noteCarriedHealthReads(run, [
      { call: { name: 'get_health', arguments: '{}' }, output: `${JSON.stringify({ ok: true, data: { hrv_ms: 61 } })}\n[a note the loop appends]` },
      { call: { name: 'query_calendar', arguments: '{}' }, output: JSON.stringify({ ok: true, data: { attendees: 44 } }) },
    ], call => call.name);
    expect(await rewrite.handle({ ...write('HRV was 61 on Monday.'), name: 'health' }, run)).toMatchObject({ ok: false, code: 'rejected' });
    expect(await rewrite.handle({ ...write('44 people at the offsite.'), name: 'notes' }, run)).toMatchObject({ ok: true });
  }));

  it('a file written under a large window reads back whole under a small one; only writes are held to the budget', () => inStore(async sql => {
    const large = tools(sql, [], { profile: 20_000, notes: 20_000, constellation: 20_000, health: 20_000, topic: 20_000 });
    const long = Array.from({ length: 80 }, (_, i) => `Line ${i} of what Waldo watches for the owner this month.`).join('\n');
    expect(await large.rewrite.handle({ ...write(long), name: 'notes' }, ctx())).toMatchObject({ ok: true });
    const small = tools(sql, [], { profile: 100, notes: 100, constellation: 100, health: 100, topic: 100 });
    const read = await small.read.handle({ name: 'notes' }) as { ok: true; data: { lines: unknown[]; budget_tokens: number; tokens: number } };
    expect(read.data.lines).toHaveLength(80);
    expect(read.data.tokens).toBeGreaterThan(read.data.budget_tokens);
    expect(await small.rewrite.handle({ ...write(`${long}\nOne more.`, { read_revision: 1 }), name: 'notes' }, ctx())).toMatchObject({ ok: false });
  }));
});
