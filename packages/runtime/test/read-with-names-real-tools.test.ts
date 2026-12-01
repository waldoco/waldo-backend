import { describe, expect, it } from 'vitest';
import { toolNameSchema } from '@waldo/contracts';

// Every "read with" pointer the loop hands the model must name a tool that exists, or the model follows it into a dead end.
// @ts-expect-error vite-only API; this package carries no vite client types
const sources: Record<string, string> = import.meta.glob(['../src/channels/owner-do.ts', '../src/inbox/loop-port.ts', '../src/prompt/run-context.ts', '../src/tasks/run-inventory.ts'], { query: '?raw', import: 'default', eager: true });
const SOURCES = Object.values(sources);
const NOT_TOOLS = new Set(['thread_id', 'calendar_id', 'date_range', 'job_id']);
const TOOLS = new Set<string>(toolNameSchema.options);

const pointers = (source: string): string[] => {
  const literal = [...source.matchAll(/read_with: (?:'([^']*)'|`([^`]*)`)/g)].map(match => match[1] ?? match[2] ?? '');
  // The inventory's tool lists (tasks/run-inventory.ts) become read_with pointers.
  const listed = [...source.matchAll(/tools: \[([^\]]*)\]/g)].map(match => match[1]!);
  const helpers = [...source.matchAll(/`((?:read_thread|query_calendar|query_phone_calendar|whats_new_since)[^`]*)`/g)].map(match => match[1]!);
  return [...literal, ...helpers, ...listed];
};

describe('read_with pointers name real tools', () => {
  it('every snake_case name in a read_with pointer is in the tool catalogue', () => {
    const named = SOURCES.flatMap(pointers)
      .flatMap(text => text.replace(/\$\{[^}]*\}/g, ' ').match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])
      .filter(name => !NOT_TOOLS.has(name));
    expect(SOURCES).toHaveLength(4);
    expect(named.length).toBeGreaterThan(5);
    expect([...new Set(named)].filter(name => !TOOLS.has(name))).toEqual([]);
  });
});
