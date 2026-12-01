import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { memoryFiles } from '../src/memory/memory-files';
import { memoryFilesHandler } from '../src/memory/memory-file-tools';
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
const tools = (sql: SqlStorage, budgets = BUDGETS) => {
  const handler = memoryFilesHandler({ files: memoryFiles(sql), budgets: () => budgets, now: () => AT });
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

  // Health facts and Waldo's reads of them may be kept, numbers included (CLAUDE.md, owner rulings 1 Dec): a write is never
  // refused for a health number, from the health plane or from a run over outside content, whose line is marked outside.
  it('keeps a health number, read from the health plane or from outside content', () => inStore(async sql => {
    const { handler } = tools(sql);
    expect(await handler.handle({ command: 'write', path: 'health', read_revision: 0, content: 'Overnight HRV ran 48 ms this week, below the usual 55.', reason: 'pattern' }, { turnId: 't1' } as never)).toMatchObject({ ok: true });
    const outside = await handler.handle({ command: 'write', path: 'notes', read_revision: 0, content: 'The clinic letter says resting HR 52.', reason: 'letter' }, { turnId: 't2', toolArgSourceTaint: 'external', taintOrigins: ['mail', 'run'] } as never);
    expect(outside).toMatchObject({ ok: true });
    expect(memoryFiles(sql).read('notes').lines).toEqual([{ text: 'The clinic letter says resting HR 52.', by: 'waldo', outside: true }]);
  }));

  it('store refusals read as next steps: stale, a dropped owner line, over budget', () => inStore(async sql => {
    const { rewrite } = tools(sql);
    await rewrite.handle(write('no meetings before 10.', { owner_lines: ['no meetings before 10.'] }), ctx(OWNER_TURN));
    expect((await rewrite.handle(write('x'), ctx()) as { error: string }).error).toMatch(/revision 1/);
    expect((await rewrite.handle(write('Something else.', { read_revision: 1 }), ctx()) as { error: string }).error).toMatch(/no meetings before 10\./);
    const long = Array.from({ length: 2000 }, (_, i) => `no meetings before 10. Line ${i} of a very long profile.`).join('\n');
    expect((await rewrite.handle(write(`no meetings before 10.\n${long}`, { read_revision: 1 }), ctx()) as { error: string }).error).toMatch(/condense/i);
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
    const { rewrite } = tools(sql, { profile: 100, notes: 100, constellation: 100, health: 100, topic: 100 });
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

  it('a file written under a large window reads back whole under a small one; only writes are held to the budget', () => inStore(async sql => {
    const large = tools(sql, { profile: 20_000, notes: 20_000, constellation: 20_000, health: 20_000, topic: 20_000 });
    const long = Array.from({ length: 80 }, (_, i) => `Line ${i} of what Waldo watches for the owner this month.`).join('\n');
    expect(await large.rewrite.handle({ ...write(long), name: 'notes' }, ctx())).toMatchObject({ ok: true });
    const small = tools(sql, { profile: 100, notes: 100, constellation: 100, health: 100, topic: 100 });
    const read = await small.read.handle({ name: 'notes' }) as { ok: true; data: { lines: unknown[]; budget_tokens: number; tokens: number } };
    expect(read.data.lines).toHaveLength(80);
    expect(read.data.tokens).toBeGreaterThan(read.data.budget_tokens);
    expect(await small.rewrite.handle({ ...write(`${long}\nOne more.`, { read_revision: 1 }), name: 'notes' }, ctx())).toMatchObject({ ok: false });
  }));
});
