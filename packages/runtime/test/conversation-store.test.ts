import { describe, expect, it } from 'vitest';
import { ConversationTree, type ConversationEntry } from '@waldo/contracts';
import { durableConversationStore, restoreConversation } from '../src/channels/conversation-store';

const memoryStorage = () => {
  const data = new Map<string, unknown>();
  return {
    get: async (key: string) => data.get(key),
    put: async (entries: Record<string, unknown>) => { for (const [key, value] of Object.entries(entries)) data.set(key, value); },
    list: async ({ prefix }: { prefix: string }) => new Map([...data].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))),
  } as unknown as DurableObjectStorage;
};

const entry = (id: string, parentId: string | null, text: string, role?: ConversationEntry['role']): ConversationEntry => ({
  id, ownerId: 'owner', chatId: 'telegram-1', parentId, threadAnchorId: null,
  surface: 'telegram', modelPayload: text, appPayload: text, modelProjection: { mode: 'include' }, role,
});

describe('durableConversationStore', () => {
  it('restores the whole conversation into a fresh tree after eviction', async () => {
    const storage = memoryStorage();
    const before = durableConversationStore(storage);
    await before.save([entry('u1', null, 'hi', 'user'), entry('a1', 'u1', 'hello', 'assistant')], 'a1');
    await before.save([entry('u2', 'a1', 'plans?', 'user'), entry('a2', 'u2', 'gym at 6', 'assistant')], 'a2');

    const tree = new ConversationTree();
    const leaf = await restoreConversation(tree, durableConversationStore(storage));

    expect(leaf).toBe('a2');
    expect(tree.modelContext('a2')).toEqual([
      { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'plans?' }, { role: 'assistant', content: 'gym at 6' },
    ]);
  });

  it('starts empty when nothing was saved', async () => {
    const tree = new ConversationTree();
    expect(await restoreConversation(tree, durableConversationStore(memoryStorage()))).toBeNull();
  });
});

// A chat's own chain (an owner without the app) compacts as the owner's chain does.
describe('durableConversationStore compaction', () => {
  const summary = (id: string, parentId: string, text: string, rows: number): ConversationEntry => ({
    ...entry(id, parentId, text, 'compaction'), covers: { from_id: 'u1', to_id: parentId, rows }, chatId: 'telegram-1',
  } as ConversationEntry);

  it('appends the summary without moving the leaf, and a later summary supersedes it in place', async () => {
    const storage = memoryStorage();
    const store = durableConversationStore(storage);
    await store.save([entry('u1', null, 'hi', 'user'), entry('a1', 'u1', 'hello', 'assistant'), entry('u2', 'a1', 'plans?', 'user'), entry('a2', 'u2', 'gym at 6', 'assistant')], 'a2');
    expect(await store.appendCompaction!(summary('c1', 'a1', 'They said hello.', 2), null)).toBe(true);
    expect(await storage.get('conv-leaf')).toBe('a2');
    expect(await store.appendCompaction!(summary('c1', 'a1', 'They said hello.', 2), null)).toBe(true);
    expect(await store.appendCompaction!(summary('c2', 'a2', 'They said hello and plan the gym at 6.', 4), 'c1')).toBe(true);
    const { entries } = await store.load();
    expect(entries.filter((row) => row.id === 'c1')).toHaveLength(1);
    expect(entries.find((row) => row.id === 'c1')).toMatchObject({ modelProjection: { mode: 'omit' } });
    expect(entries.find((row) => row.id === 'c2')).toMatchObject({ role: 'compaction', modelPayload: 'They said hello and plan the gym at 6.' });
  });

  it('writes nothing when the fence refuses, or a source row changed since the summary was made', async () => {
    const storage = memoryStorage();
    const store = durableConversationStore(storage);
    const rows = [entry('u1', null, 'hi', 'user'), entry('a1', 'u1', 'hello', 'assistant')];
    await store.save(rows, 'a1');
    expect(await store.appendCompaction!(summary('c1', 'a1', 'x', 2), null, undefined, { sources: rows, admits: () => false })).toBe(false);
    expect(await store.appendCompaction!(summary('c1', 'a1', 'x', 2), null, undefined, { sources: [entry('u1', null, 'changed', 'user')], admits: () => true })).toBe(false);
    expect((await store.load()).entries.some((row) => row.role === 'compaction')).toBe(false);
    expect(await store.appendCompaction!(summary('c1', 'a1', 'x', 2), null, undefined, { sources: rows, admits: () => true })).toBe(true);
  });

  it('keeps when it last tried, per chain', async () => {
    const store = durableConversationStore(memoryStorage());
    expect(await store.compactionAttempt!('telegram:1')).toBeNull();
    await store.noteCompactionAttempt!('telegram:1', 42);
    expect(await store.compactionAttempt!('telegram:1')).toBe(42);
  });
});
