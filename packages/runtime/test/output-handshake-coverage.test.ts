import { describe, expect, it } from 'vitest';
import { APP_SERVED_REVISIONS } from '../../contracts/src/app/contract-history';

// Every contract name a route reads from x-waldo-app-contract must be in the handshake's served list, or a behind app is told
// the backend does not know it. Layer: SOURCE (reads source text).
// @ts-expect-error -- Vite replaces a literal import.meta.glob call at build time
const sources: Record<string, string> = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });

describe('version handshake coverage', () => {
  it('names every contract a route reads', () => {
    const read = new Set<string>();
    for (const text of Object.values(sources)) for (const match of text.matchAll(/appContractRevision\([^;]*?'([a-z_]+)'\)/g)) read.add(match[1]!);
    expect(read.size).toBeGreaterThan(3);
    expect([...read].filter(name => !Object.hasOwn(APP_SERVED_REVISIONS, name)).sort()).toEqual([]);
  });
});
