import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, type ToolHandler, type ToolName } from '@waldo/contracts';
import { workspaceStore, type Provenance, type WorkspaceState } from '@waldo/workspace';
import { dispatchTool } from '../src/tools/dispatcher';
import { sanitise } from '../src/scribe/sanitiser';
import { claimStore } from '../src/memory/claims';
import { importedQuote } from '../src/memory/import-ref';
import { importHandlers, readExport } from '../src/memory/imports';
import { importEvidence } from '../src/memory/import-ref';
import { memoryHandlers, type MemoryToolContext } from '../src/tools/live/memory';
import { OPEN_PUBLIC } from '../src/hooks/egress-policy';
import { OWNER_CHAT_RUN } from './helpers/run-facts';

// The "memory" another assistant exports as markdown or text, and the owner's own notes about themselves (owner request, 30
// November): read whole and paged, kept as the owner's own statements labelled with where they came from, health numbers
// only as dated statements, credentials refused. Synthetic files only.
const CHATGPT_MEMORY = '# Memory\n\nI run a small design studio in Pune.\n\nMy sister Priya lives in Bengaluru and we talk every Sunday.\n\nMy resting heart rate is usually 54 bpm.';
const NOTES = 'Things about me\n\nI prefer meetings after 11am.\nMy API key is sk-live-0000000000000000000000000000';
const text = (value: string) => new TextEncoder().encode(value);
const OWNER = 'owner-import';
let sequence = 0;
const id = (n: number) => `abcdefab-cdef-4abc-8abc-${n.toString(16).padStart(12, '0')}`;
const withStorage = <T>(fn: (storage: DurableObjectStorage) => T | Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`owner-import-doc-${sequence++}`)), (_instance, state) => fn(state.storage));

const setup = async (storage: DurableObjectStorage, keepsHealth = true) => {
  let state: WorkspaceState = { binding: null, files: [], bodies: [], operations: [] }; let n = 10; const objects = new Map<string, Uint8Array>();
  const workspace = await workspaceStore({ binding: { ownerId: id(1), environment: 'test', namespace: 'ns', doName: 'owner', doId: 'do', stateVersion: 1, mappingVersion: 1 }, admit: async () => ({ status: 'ok' }),
    metadata: { transaction(f) { const s = structuredClone(state); const r = f(s); state = s; return r; } },
    bodies: { put: async (b, v) => { objects.set(b.blob_id, v); }, get: async b => objects.get(b.blob_id) ?? null, remove: async b => { objects.delete(b.blob_id); } }, now: () => 0, newId: () => id(n++) });
  const upload = async (path: string, content: Uint8Array, mime = 'text/markdown', provenance: Provenance = 'owner_upload') =>
    workspace.write({ path, bytes: content, mime, expected_revision: 0, provenance, operation_id: id(n++) });
  const transaction = <T>(work: () => T) => storage.transactionSync(work);
  const claims = claimStore(storage.sql, transaction);
  const hidden: string[] = [];
  const handlers: ToolHandler<any, unknown, MemoryToolContext>[] = [
    ...importHandlers({ open: async () => workspace, store: Object.assign(claims, { keepsHealth: () => keepsHealth }), sql: storage.sql, transaction, now: () => new Date('2026-11-30T10:00:00Z') }),
    ...memoryHandlers({ sql: storage.sql, store: claims, transaction, conversationRef: 'app:main', hideHistory: async texts => { hidden.push(...texts); } }),
  ];
  const runScope = { runId: `run-${sequence}`, attempt: 'a1', deadline: Date.now() + 60_000, signal: new AbortController().signal, admit: () => {}, commit: <T>(work: () => T) => storage.transactionSync(work) };
  const context = (ownerSaid: string): MemoryToolContext => ({
    authenticatedUserId: OWNER, trigger: 'user_message', sourceTaint: null, toolArgSourceTaint: null, egressAllowlist: [OPEN_PUBLIC], hasApproval: () => false, sanitise, runScope, runTools: OWNER_CHAT_RUN,
    session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1 }),
    memoryTurn: { ownerId: OWNER, conversationRef: 'app:main', current: { message_ref: 'm1', text: ownerSaid }, recent: [] },
  });
  let call = 0;
  // The turn has read the export by the time it imports, so every call after the first runs with outside text in the turn.
  const run = (name: ToolName, args: unknown, ownerSaid = 'Here is my ChatGPT export, bring in what matters.', taint: 'external' | null = 'external') =>
    dispatchTool({ id: `call-${call++}`, name, args }, { ...context(ownerSaid), toolArgSourceTaint: taint }, { handlers });
  return { workspace, upload, claims, run, hidden };
};
type Imported = { results: { index: number; status: string; id?: number; reason?: string }[] };
const dataOf = <T>(result: Awaited<ReturnType<typeof dispatchTool>>): T => { if (!result.ok) throw new Error(`${result.code}: ${result.error}`); return result.data as T; };

describe('a memory or notes file the owner uploads', () => {
  it('reads a .md or .txt file as one document of paragraphs, and a notes source only as text', () => {
    const read = readExport('chatgpt', text(CHATGPT_MEMORY), { path: 'chatgpt-memory.md', mime: 'text/markdown', updated_at: 0 })!;
    expect(read).toHaveLength(1);
    expect(read[0]!.id).toBe('document');
    expect(read[0]!.messages.map(message => message.text)).toEqual(['# Memory', 'I run a small design studio in Pune.', 'My sister Priya lives in Bengaluru and we talk every Sunday.', 'My resting heart rate is usually 54 bpm.']);
    expect(readExport('notes', text('[]'), { path: 'notes.json', mime: 'application/json', updated_at: 0 })).toBeNull();
    expect(readExport('notes', text('plain'), { path: 'me.txt', mime: 'text/plain', updated_at: 0 })![0]!.messages).toEqual([{ text: 'plain', at: 0 }]);
    // Gemini and Grok have no chat-export reader: like notes, they come only as a memory file.
    for (const source of ['gemini', 'grok'] as const) {
      expect(readExport(source, text('Prefers short replies.'), { path: `${source}-memory.md`, mime: 'text/markdown', updated_at: 0 })![0]!.messages).toEqual([{ text: 'Prefers short replies.', at: 0 }]);
      expect(readExport(source, text('[]'), { path: 'export.json', mime: 'application/json', updated_at: 0 })).toBeNull();
      expect(importEvidence(source, 'I prefer short replies', true)).toBe(`the owner in their ${source === 'gemini' ? 'Gemini' : 'Grok'} memory: "I prefer short replies"`);
    }
  });

  it('keeps what another assistant wrote as Waldo\'s read, labelled with where it came from, and reading it marks nothing as outside', () => withStorage(async storage => {
    const t = await setup(storage);
    const file = await t.upload('chatgpt-memory.md', text(CHATGPT_MEMORY));
    const read = await t.run('read_import', { source: 'chatgpt', file_id: file.file_id, revision: file.revision });
    // The owner gave this document: it is their own import, so its read carries no outside stamp.
    expect(read).toMatchObject({ ok: true, source_taint: null });
    const listed = dataOf<{ conversations: { conversation_id: string }[] }>(read);
    expect(listed.conversations.map(c => c.conversation_id)).toEqual(['document']);
    const imported = dataOf<Imported>(await t.run('import_memories', { source: 'chatgpt', file_id: file.file_id, revision: file.revision, claims: [
      { kind: 'fact', text: 'Runs a small design studio in Pune', evidence_quote: 'I run a small design studio in Pune', conversation_id: 'document' },
      { kind: 'fact', text: 'Has a studio in Mumbai', evidence_quote: 'my studio in Mumbai is big', conversation_id: 'document' },
    ] }));
    expect(imported.results.map(r => r.status)).toEqual(['stored', 'refused']);
    const stored = t.claims.claims().find(claim => claim.text === 'Runs a small design studio in Pune')!;
    expect(stored).toMatchObject({ origin: 'agent', source: 'inferred' });
    expect(stored.evidence).toBe('the owner in their ChatGPT memory: "I run a small design studio in Pune"');
    expect(importedQuote(stored)).toBe('I run a small design studio in Pune');
  }));

  it('keeps a health number only as a dated statement, never with health memory off, and refuses a credential', () => withStorage(async storage => {
    const t = await setup(storage);
    const memory = await t.upload('chatgpt-memory.md', text(CHATGPT_MEMORY));
    const health = { kind: 'health', text: 'Resting heart rate is usually 54 bpm', evidence_quote: 'My resting heart rate is usually 54 bpm', conversation_id: 'document' };
    // A turn that read the file itself keeps the reading too (owner rulings, 1 December 2026: memory may hold health numbers),
    // as a dated statement; only the owner's health memory setting turns it off (below).
    const tainted = dataOf<Imported>(await t.run('import_memories', { source: 'chatgpt', file_id: memory.file_id, revision: memory.revision, claims: [health] }));
    expect(tainted.results[0]).toMatchObject({ status: 'stored' });
    expect(t.claims.claims().find(claim => claim.kind === 'health')?.text).toBe('Resting heart rate is usually 54 bpm (as the owner wrote it, 2026-11-30)');
    const notes = await t.upload('about-me.txt', text(NOTES), 'text/plain');
    // A credential in the arguments is removed in place before the handler runs, so no stored claim carries it.
    await t.run('import_memories', { source: 'notes', file_id: notes.file_id, revision: notes.revision, claims: [
      { kind: 'fact', text: 'Their API key', evidence_quote: 'My API key is sk-live-0000000000000000000000000000', conversation_id: 'document' }] });
    expect(JSON.stringify(t.claims.claims())).not.toContain('sk-live-0000');
    const kept = dataOf<Imported>(await t.run('import_memories', { source: 'notes', file_id: notes.file_id, revision: notes.revision, claims: [
      { kind: 'preference', text: 'Prefers meetings after 11am', evidence_quote: 'I prefer meetings after 11am', conversation_id: 'document' },
    ] }));
    expect(kept.results.map(r => r.status)).toEqual(['stored']);
    // The owner's own notes are their statements.
    expect(t.claims.claims().find(claim => claim.text === 'Prefers meetings after 11am')).toMatchObject({ origin: 'owner', source: 'stated', evidence: 'the owner in their own notes: "I prefer meetings after 11am"' });
  }));

  it('with health memory off, no health number is kept from a file', () => withStorage(async storage => {
    const t = await setup(storage, false);
    const memory = await t.upload('chatgpt-memory.md', text(CHATGPT_MEMORY));
    const result = dataOf<Imported>(await t.run('import_memories', { source: 'chatgpt', file_id: memory.file_id, revision: memory.revision, claims: [
      { kind: 'health', text: 'Resting heart rate is usually 54 bpm', evidence_quote: 'My resting heart rate is usually 54 bpm', conversation_id: 'document' }] }, 'Keep my resting heart rate from it.', null));
    expect(result.results[0]).toMatchObject({ status: 'refused', reason: 'health_memory_off' });
  }));
});
