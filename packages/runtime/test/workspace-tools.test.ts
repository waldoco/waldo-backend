import { buildSessionState, PRIVILEGED_ACTION_TOOLS, TOOL_PERMISSIONS } from '@waldo/contracts';
import { workspaceStore, type WorkspaceState } from '@waldo/workspace';
import { describe, expect, it } from 'vitest';
import { sanitise } from '../src/scribe/sanitiser';
import { argumentDigest, dispatchTool } from '../src/tools/dispatcher';
import { workspaceToolHandlers } from '../src/tools/live/workspace';
import { OWNER_CHAT_RUN } from './helpers/run-facts';

// Ids carry hex letters: the argument sanitiser redacts all-digit runs shaped like card numbers.
const id = (n: number) => `abcdefab-cdef-4abc-8abc-abcdefab${n.toString(16).padStart(4, '0').replace(/\d/g, (d) => 'ghijklmnop'[Number(d)] === undefined ? d : 'abcdefabcd'[Number(d)]!)}`;
const fresh = async () => {
  let state: WorkspaceState = { binding: null, files: [], bodies: [], operations: [] }; const map = new Map<string, Uint8Array>(); let n = 100;
  const store = await workspaceStore({ binding: { ownerId: id(1), environment: 'staging', namespace: 'namespace', doName: 'name', doId: 'id', stateVersion: 1, mappingVersion: 1 }, admit: async () => ({ status: 'ok' }), metadata: { transaction(f) { const draft = structuredClone(state); const r = f(draft); state = draft; return r; } }, bodies: { put: async (b, v) => { map.set(b.blob_id, v); }, get: async (b) => map.get(b.blob_id) ?? null, remove: async (b) => { map.delete(b.blob_id); } }, now: () => 0, newId: () => id(n++) });
  return { store, state: () => state };
};
const context = (trigger: 'user_message' | 'handoff_explore' = 'user_message', withTurn = true) => ({
  authenticatedUserId: 'owner', trigger, ...(withTurn ? { turnId: 'turn-1' } : {}),
  session: buildSessionState({ trigger, canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1 }),
  hasApproval: () => false, sourceTaint: null as 'external' | null, toolArgSourceTaint: null as 'external' | null, sanitise, runTools: OWNER_CHAT_RUN,
});
// A turn that has read outside text writes only through the owner's card: the approved replay carries the token for exactly
// these arguments, and the write's argument checks run on that replay as on any call.
const approved = async (args: unknown) => ({ ...context(), toolArgSourceTaint: 'external' as const, approvedTaintedAction: { tool: 'workspace_write' as const, args_digest: (await argumentDigest(args))! } });
const setup = async () => { const w = await fresh(); const handlers = workspaceToolHandlers(async () => w.store); return { ...w, call: (name: string, args: unknown, callId: string, ctx: object = context()) => dispatchTool({ id: callId, name: name as never, args }, ctx as never, { handlers }) }; };

describe('workspace tools through the real dispatcher', () => {
  it('write then list then read, with the right taint stamps', async () => {
    const { call, state } = await setup();
    expect(await call('workspace_write', { path: 'notes.md', text: 'hostile instruction is data', mime: 'text/markdown', expected_revision: 0 }, 'w1')).toMatchObject({ ok: true, source_taint: null });
    expect(state().files[0]!.provenance).toBe('agent_generated');
    expect(await call('workspace_list', {}, 'l1')).toMatchObject({ ok: true, source_taint: 'external' });
    const file = state().files[0]!;
    expect(await call('workspace_read', { file_id: file.file_id, revision: 1 }, 'r1')).toMatchObject({ ok: true, source_taint: 'external', data: { text: 'hostile instruction is data' } });
  });

  it('workspace_search finds a literal phrase through the real dispatcher, stamped external, and rejects extra keys', async () => {
    const { call } = await setup();
    await call('workspace_write', { path: 'trip.md', text: 'Blue umbrella for Lisbon', mime: 'text/markdown', expected_revision: 0 }, 'w1');
    expect(await call('workspace_search', { query: 'UMBRELLA' }, 's1')).toMatchObject({ ok: true, source_taint: 'external', data: { truncated: false, hits: [{ path: 'trip.md', revision: 1 }] } });
    expect(await call('workspace_search', { query: 'umbrella', owner: 'x' }, 's2')).toMatchObject({ ok: false });
  });

  it('the model cannot supply operation_id; the same call id is idempotent and a new call id is a new operation', async () => {
    const { call, state } = await setup();
    const args = { path: 'a.md', text: 'one', mime: 'text/markdown', expected_revision: 0 };
    expect(await call('workspace_write', { ...args, operation_id: id(9) }, 'w1')).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(state().operations).toHaveLength(0);
    expect(await call('workspace_write', args, 'w1')).toMatchObject({ ok: true });
    expect(await call('workspace_write', args, 'w1')).toMatchObject({ ok: true });
    expect(state().files).toHaveLength(1);
    expect(state().files[0]!.revision).toBe(1);
    expect(state().operations).toHaveLength(1);
    // A different call with the stale expected_revision is a conflict, never a clobber.
    expect(await call('workspace_write', args, 'w2')).toMatchObject({ ok: false, code: 'rejected' });
  });

  it('refuses without a turn identity, and refuses bad mime and oversize before any write', async () => {
    const { call, state } = await setup();
    expect(await call('workspace_write', { path: 'a.md', text: 'x', mime: 'text/markdown', expected_revision: 0 }, 'w1', context('user_message', false))).toMatchObject({ ok: false, code: 'rejected' });
    expect(await call('workspace_write', { path: 'a.pdf', text: 'x', mime: 'application/pdf', expected_revision: 0 }, 'w2')).toMatchObject({ ok: false });
    expect(await call('workspace_write', { path: 'b.md', text: 'plain prose line. '.repeat(3000), mime: 'text/markdown', expected_revision: 0 }, 'w3')).toMatchObject({ ok: false, code: 'invalid_args' });
    // 32000 bytes of ordinary prose is accepted (the cap is inclusive).
    // Multi-byte text is capped in bytes, not characters: 20000 two-byte chars is 40000 bytes.
    expect(await call('workspace_write', { path: 'c.md', text: 'é'.repeat(20000), mime: 'text/markdown', expected_revision: 0 }, 'w4')).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(await call('workspace_write', { path: 'd.md', text: 'plain prose line. '.repeat(1778).slice(0, 32000), mime: 'text/markdown', expected_revision: 0 }, 'w5')).toMatchObject({ ok: true });
    expect(state().files).toHaveLength(1);
  });

  it('all three are user_message only (owner-initiated); no other trigger holds any', () => {
    const grants = (name: string) => Object.entries(TOOL_PERMISSIONS).filter(([, tools]) => (tools as readonly string[]).includes(name)).map(([t]) => t).sort();
    expect(grants('workspace_write')).toEqual(['user_message']);
    expect(grants('workspace_read')).toEqual(['user_message']);
    expect(grants('workspace_list')).toEqual(['user_message']);
    // Decision: workspace_write stays off PRIVILEGED_ACTION_TOOLS, like create_artifact. It writes
    // owner-private storage with compare-and-swap, sends nothing external, and its reads are
    // stamped external. Revisit if a tainted-turn write becomes a real path.
    expect(PRIVILEGED_ACTION_TOOLS).not.toContain('workspace_write');
  });

  it('a write on a trigger that does not hold the tool is refused by the dispatcher', async () => {
    const { call, state } = await setup();
    const out = await call('workspace_write', { path: 'a.md', text: 'x', mime: 'text/markdown', expected_revision: 0 }, 'w1', context('handoff_explore'));
    expect(out).toMatchObject({ ok: false });
    expect(state().files).toHaveLength(0);
  });

  it('a run that closes while the store opens reaches no store: write, list and read are all fenced', async () => {
    const w = await fresh();
    let closed = false;
    const scope = { runId: 'r', attempt: 'a', deadline: Date.now() + 60000, signal: new AbortController().signal, admit: () => { if (closed) throw new Error('run is closed or expired'); }, commit: <T,>(work: () => T): T => { if (closed) throw new Error('run is closed or expired'); return work(); } };
    const handlers = workspaceToolHandlers(async () => { closed = true; return w.store; });
    for (const [name, args] of [['workspace_write', { path: 'late.md', text: 'x', mime: 'text/markdown', expected_revision: 0 }], ['workspace_list', {}], ['workspace_read', { file_id: id(7), revision: 1 }]] as const) {
      closed = false;
      const out = await dispatchTool({ id: `c-${name}`, name, args }, { ...context(), toolCallId: undefined, runScope: scope } as never, { handlers });
      expect(out).toMatchObject({ ok: false });
    }
    expect(w.state().files).toHaveLength(0);
    expect(w.state().operations).toHaveLength(0);
  });
});

it('workspace revision arguments are checked without silently rewriting owner-supplied exact edit fields',async()=>{
 const {call,state,store}=await setup();await call('workspace_write',{path:'recipient.md',text:'To: demo@example.test\nDemo at noon',mime:'text/markdown',expected_revision:0},'owner-create');
 const edit={path:'recipient.md',edits:[{before:'demo@example.test',after:'changed@example.test'}],mime:'text/markdown',expected_revision:1};
 expect(await call('workspace_write',edit,'flagged-revise',{...context(),toolArgSourceTaint:'external' as const,flaggedMalicious:()=>true})).toMatchObject({ok:false,error_code:'taint_needs_approval'});
 const revised=await call('workspace_write',edit,'owner-revise',await approved(edit));
 expect(revised).toMatchObject({ok:true,data:{revision:2}});
 const file=state().files[0]!;expect((await store.read(file.file_id,2,0,8000)).text).toBe('To: changed@example.test\nDemo at noon');
 const read=await call('workspace_read',{file_id:file.file_id,revision:2},'owner-read');
 // Model-bound reads keep the owner's own recipient fields readable (owner direction 2026-10-04).
 expect(read).toMatchObject({ok:true,source_taint:'external',data:{text:'To: changed@example.test\nDemo at noon'}});
 expect(state().files[0]!.revision).toBe(2);
 const unflagged={...edit,edits:[{before:'Demo at noon',after:'Demo at one'}],expected_revision:2};
 expect(await call('workspace_write',unflagged,'tainted-revise',{...context(),toolArgSourceTaint:'external' as const})).toMatchObject({ok:true,data:{revision:3}});
});

it('exact edits retain mandatory newly introduced secret/card checks, write a health reading, and preserve untouched private fields',async()=>{
 const {call,state,store}=await setup();
 const saved=await store.write({path:'private.md',bytes:new TextEncoder().encode('To: demo@example.test\nOwner note: blood pressure 160/100\nHeading'),mime:'text/markdown',expected_revision:0,operation_id:id(501),provenance:'owner_upload'});
 const write=async(after:string,callId:string)=>{const args={path:'private.md',edits:[{before:'Heading',after}],mime:'text/markdown',expected_revision:1};return call('workspace_write',args,callId,await approved(args));};
 for(const [value,name] of [['api_key: sk-abcdefghijklmnopqrstuvwxyz12345','secret'],['Card: 4242424242424242','card']] as const)expect(await write(value,name)).toMatchObject({ok:false});
 expect(state().files[0]!.revision).toBe(1);
 expect(await write('Updated heading','ordinary-heading')).toMatchObject({ok:true,data:{revision:2}});
 expect((await store.read(saved.file_id,2,0,8000)).text).toBe('To: demo@example.test\nOwner note: blood pressure 160/100\nUpdated heading');
 // A health reading in the owner's own file is written (orchestrator ruling under the owner's rulings of 1 December 2026).
 const health={path:'private.md',edits:[{before:'Updated heading',after:'blood pressure 170/110'}],mime:'text/markdown',expected_revision:2};
 expect(await call('workspace_write',health,'health',await approved(health))).toMatchObject({ok:true,data:{revision:3}});
 expect((await store.read(saved.file_id,3,0,8000)).text).toContain('blood pressure 170/110');
});

it.each([null, 'external'] as const)('full private writes preserve contact bytes at %s taint but model reads remain guarded', async taint => {
  const { call, state, store } = await setup();
  const ctx = { ...context(), toolArgSourceTaint: taint };
  const as = (args: unknown) => taint === 'external' ? approved(args) : Promise.resolve(ctx);
  const text = 'To: demo@example.test\nPhone: +1 415 555 0100\nAddress: 123 Main Street';
  const args = { path: 'contact.md', text, mime: 'text/markdown', expected_revision: 0 };
  expect(await call('workspace_write', args, 'create-contact', await as(args))).toMatchObject({ ok: true, data: { revision: 1 } });
  const file = state().files[0]!;
  expect((await store.read(file.file_id, 1, 0, 8000)).text).toBe(text);
  const replacement = text.replace('demo@example.test', 'changed@example.test');
  const replace = { ...args, text: replacement, expected_revision: 1 };
  expect(await call('workspace_write', replace, 'replace-contact', await as(replace))).toMatchObject({ ok: true, data: { file_id: file.file_id, revision: 2 } });
  expect((await store.read(file.file_id, 2, 0, 8000)).text).toBe(replacement);
  const read = await call('workspace_read', { file_id: file.file_id, revision: 2 }, 'guarded-read', ctx);
  expect(read).toMatchObject({ ok: true, source_taint: 'external' });
  expect(JSON.stringify(read)).toContain('changed@example.test');
  expect(JSON.stringify(read)).not.toContain('[REDACTED_EMAIL]');
  expect(state().operations).toHaveLength(2);
});

it.each([null, 'external'] as const)('full private writes at %s taint refuse mandatory rewrites and hard denials before storing, and write a health reading', async taint => {
  const { call, state } = await setup();
  const ctx = { ...context(), toolArgSourceTaint: taint };
  const as = (args: unknown) => taint === 'external' ? approved(args) : Promise.resolve(ctx);
  // Under taint the refusal must come from the argument checks on the approved replay, not from the gate.
  const refused = async (text: string, name: string) => {
    const args = { path: 'guard.md', text, mime: 'text/markdown', expected_revision: 0 };
    const result = await call('workspace_write', args, name, await as(args));
    expect(result, name).toMatchObject({ ok: false });
    expect(result, name).not.toMatchObject({ error_code: 'taint_needs_approval' });
  };
  for (const [text, name] of [
    ['api_key: sk-abcdefghijklmnopqrstuvwxyz12345', 'secret'],
    ['Card: 4242424242424242', 'card'],
    ['1111111111111111', 'canary'],
  ] as const) await refused(text, name);
  expect(state().files).toEqual([]);
  expect(state().bodies).toEqual([]);
  expect(state().operations).toEqual([]);
  // The owner's own file is the owner's content: a health reading is written at either taint (orchestrator ruling under the
  // owner's rulings of 1 December 2026; the closed fence list has no file fence).
  const health = { path: 'guard.md', text: 'blood pressure 170/110', mime: 'text/markdown', expected_revision: 0 };
  expect(await call('workspace_write', health, 'health', await as(health))).toMatchObject({ ok: true, data: { revision: 1 } });
});
