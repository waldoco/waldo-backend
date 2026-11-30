import { describe, expect, it } from 'vitest';
import { MEMORY_FILE_CONTENT_MAX_CHARS, memoryFileViewSchema, readMemoryFileArgsSchema, rewriteMemoryFileArgsSchema } from './memory-files';

describe('memory file tools contract', () => {
  it('read_memory_file takes a file name and, for history, a past revision', () => {
    expect(readMemoryFileArgsSchema.safeParse({ name: 'profile' }).success).toBe(true);
    expect(readMemoryFileArgsSchema.safeParse({ name: 'constellation', revision: 3 }).success).toBe(true);
    for (const bad of [{}, { name: 'diary' }, { name: 'notes', revision: 0 }, { name: 'notes', revision: 1.5 }, { name: 'notes', extra: true }]) {
      expect(readMemoryFileArgsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('rewrite_memory_file takes the whole file, the revision read and a reason; owner lines only as a list of lines', () => {
    const ok = { name: 'notes', read_revision: 0, content: 'Watching the lease reply.', reason: 'first notes' };
    expect(rewriteMemoryFileArgsSchema.safeParse(ok).success).toBe(true);
    expect(rewriteMemoryFileArgsSchema.safeParse({ ...ok, owner_lines: ['No meetings before 10.'] }).success).toBe(true);
    for (const bad of [{ ...ok, reason: '  ' }, { ...ok, read_revision: -1 }, { ...ok, name: 'diary' }, { ...ok, content: 'x'.repeat(MEMORY_FILE_CONTENT_MAX_CHARS + 1) },
      { ...ok, owner_lines: 'one line' }, { ...ok, owner_lines: [''] }, { ...ok, by: 'owner' }]) {
      expect(rewriteMemoryFileArgsSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it('a file reads back with each line\'s author and outside mark, its revision and its budget', () => {
    const view = { name: 'profile', revision: 2, lines: [{ text: 'Works in product.', by: 'waldo', outside: false }], written_by: 'owner', reason: 'the owner edited this file', at: '2026-11-30T09:00:00.000Z', budget_tokens: 5132, tokens: 5 };
    expect(memoryFileViewSchema.parse(view)).toEqual(view);
    expect(memoryFileViewSchema.safeParse({ ...view, lines: [{ text: 'x', by: 'someone' , outside: false }] }).success).toBe(false);
    expect(memoryFileViewSchema.safeParse({ ...view, written_by: 'worker' }).success).toBe(false);
  });
});
