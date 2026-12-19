import { describe, expect, it } from 'vitest';
import { MEMORY_FILE_CONTENT_MAX_CHARS, memoryFilesArgsSchema, memoryFileViewSchema, memoryIndexViewSchema } from './memory-files';

describe('memory_files tool contract', () => {
  const ok = (args: unknown) => memoryFilesArgsSchema.safeParse(args).success;

  it('view takes nothing for the index, a path for a file, a revision for its history', () => {
    for (const args of [{ command: 'view' }, { command: 'view', page: 2 }, { command: 'view', path: 'profile' }, { command: 'view', path: 'people/priya-nair.md', revision: 3 }]) {
      expect(ok(args), JSON.stringify(args)).toBe(true);
    }
    for (const args of [{ command: 'view', path: 'diary' }, { command: 'view', path: 'People/Priya.md' }, { command: 'view', path: '../profile.md' }, { command: 'view', revision: 0 }, { command: 'look' }]) {
      expect(ok(args), JSON.stringify(args)).toBe(false);
    }
  });

  it('write needs the file, the revision read, the content and why', () => {
    const write = { command: 'write', path: 'notes', read_revision: 0, content: 'Watching the lease reply.', reason: 'first notes' };
    expect(ok(write)).toBe(true);
    expect(ok({ ...write, owner_lines: ['No meetings before 10.'], summary: 'ignored on core files' })).toBe(true);
    for (const drop of ['path', 'read_revision', 'content', 'reason']) {
      const { [drop]: _gone, ...rest } = write as Record<string, unknown>;
      expect(ok(rest), drop).toBe(false);
    }
    expect(ok({ ...write, content: 'x'.repeat(MEMORY_FILE_CONTENT_MAX_CHARS + 1) })).toBe(false);
    expect(ok({ ...write, owner_lines: 'one line' })).toBe(false);
    expect(ok({ ...write, by: 'owner' })).toBe(false);
  });

  it('create, rename and retire are for topic files only, each with what it needs', () => {
    expect(ok({ command: 'create', path: 'people/sam-okafor.md', content: 'Coach.', summary: 'Sam, strength coach', reason: 'recurs' })).toBe(true);
    expect(ok({ command: 'create', path: 'people/sam-okafor.md', content: 'Coach.', reason: 'recurs' })).toBe(false);
    expect(ok({ command: 'create', path: 'profile', content: 'x', summary: 's', reason: 'r' })).toBe(false);
    expect(ok({ command: 'rename', path: 'people/sam.md', new_path: 'people/sam-okafor.md', read_revision: 2, reason: 'full name' })).toBe(true);
    expect(ok({ command: 'rename', path: 'people/sam.md', new_path: 'notes', read_revision: 2, reason: 'r' })).toBe(false);
    expect(ok({ command: 'retire', path: 'projects/old-launch.md', read_revision: 4, reason: 'done' })).toBe(true);
    expect(ok({ command: 'retire', path: 'notes', read_revision: 4, reason: 'r' })).toBe(false);
  });

  it('str_replace and insert edit lines of a file at the revision read, each with what it needs', () => {
    const replace = { command: 'str_replace', path: 'profile', read_revision: 3, old_str: 'Runs on Sundays.', new_str: 'Runs on Saturdays.', reason: 'moved' };
    const insert = { command: 'insert', path: 'people/sam-okafor.md', read_revision: 1, insert_line: 0, insert_text: 'Coach since May.', reason: 'new' };
    expect(ok(replace)).toBe(true);
    expect(ok({ ...replace, new_str: '' })).toBe(true);
    expect(ok(insert)).toBe(true);
    for (const drop of ['path', 'read_revision', 'old_str', 'new_str', 'reason']) {
      const { [drop]: _gone, ...rest } = replace as Record<string, unknown>;
      expect(ok(rest), drop).toBe(false);
    }
    for (const drop of ['path', 'read_revision', 'insert_line', 'insert_text', 'reason']) {
      const { [drop]: _gone, ...rest } = insert as Record<string, unknown>;
      expect(ok(rest), drop).toBe(false);
    }
    expect(ok({ ...replace, old_str: '' })).toBe(false);
    expect(ok({ ...insert, insert_line: -1 })).toBe(false);
    expect(ok({ ...insert, insert_text: '' })).toBe(false);
  });

  it('a file and the index read back with their shape', () => {
    const file = { path: 'people/priya-nair.md', revision: 2, lines: [{ text: 'Co-founder.', by: 'waldo', outside: false }], summary: 'Priya, co-founder', retired: false, written_by: 'waldo', reason: 'r', at: null, budget_tokens: 4278, tokens: 3 };
    expect(memoryFileViewSchema.parse(file)).toEqual(file);
    expect(memoryFileViewSchema.safeParse({ ...file, written_by: 'worker' }).success).toBe(false);
    const index = { core: [{ path: 'profile', summary: null, revision: 1, tokens: 10 }], topics: [{ path: 'people/priya-nair.md', summary: 'Priya, co-founder', revision: 2, tokens: 3 }], page: 1, more_pages: false };
    expect(memoryIndexViewSchema.parse(index)).toEqual(index);
  });
});
