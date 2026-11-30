import { describe, expect, it } from 'vitest';
import { inboxFactInputSchema } from '@waldo/contracts';
import { memoryImportFact } from '../src/memory/import-fact';

// The onboarding event for an uploaded memory or notes file: a valid inbox fact, a pointer to the file in words (never its
// content), and one fact per file revision. Synthetic ids only.
describe('the memory import onboarding fact', () => {
  it('points the loop at the file and the tool that reads it, and a retried upload is the same fact', () => {
    const fact = memoryImportFact({ source: 'notes', fileId: 'f-123', revision: 2, path: 'uploads/about-me.md', at: 1_000 });
    expect(inboxFactInputSchema.safeParse(fact).success).toBe(true);
    expect(fact.body).toMatchObject({ kind: 'onboarding', source: 'memory_import', event: 'page', count: 1 });
    expect((fact.body as { note: string }).note).toBe('The owner uploaded their own notes about themselves (about-me.md). Read it with read_import (source notes, file_id f-123, revision 2) and keep what matters with import_memories, labelled as from their own notes.');
    expect(memoryImportFact({ source: 'notes', fileId: 'f-123', revision: 2, path: 'x.md', at: 2_000 }).dedupe_key).toBe(fact.dedupe_key);
    expect(memoryImportFact({ source: 'notes', fileId: 'f-123', revision: 3, path: 'x.md', at: 2_000 }).dedupe_key).not.toBe(fact.dedupe_key);
  });
});
