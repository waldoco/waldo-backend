import { describe, expect, it, vi } from 'vitest';
import { ownerControlsAction, ownerControlsRead, ownerControlsView, type OwnerControlsDeps } from '../src/channels/dashboard-owner-controls';
const row = { email: 'recipient@example.com', created_at: '2026-10-01T00:00:00Z', expires_at: '2026-10-15T00:00:00Z', used_at: null as string | null, revoked_at: null as string | null };
function setup() {
  const stored = new Map<string, unknown>();
  const auth = { memberInvites: vi.fn(async () => [row]), deleteOwner: vi.fn(async () => true) };
  const put = vi.fn(async (key: string, value: unknown) => { stored.set(key, JSON.parse(JSON.stringify(value))); });
  const deps: OwnerControlsDeps = { owner: 'trusted-owner', csrf: 'current-csrf', expires: Date.now() + 43200000, auth,
    sessions: async () => [{ csrf: 'current-csrf', expires: Date.now() + 43200000 }], store: { get: async <T>(key: string) => stored.get(key) as T | undefined, put }, purgeOwnerFiles: vi.fn(async () => true), eraseOwnerStorage: vi.fn(async () => { stored.clear(); }) };
  return { deps, auth, stored, put };
}
async function form(deps: OwnerControlsDeps, view: 'invites' | 'account' = 'invites') {
  const read = await (await ownerControlsRead(view, deps)).json() as { revision: string };
  const result = new FormData();
  for (const [key, value] of Object.entries({ csrf: deps.csrf, action: view === 'invites' ? 'invite.member' : 'account.delete', value: 'recipient@example.com', view, revision: read.revision, request_id: 'request-00001', ...(view === 'account' ? { confirmation: 'DELETE' } : {}) })) result.set(key, value);
  return result;
}
describe('owner invites and account read contracts', () => {
  it('accepts only fixed views and refuses owner selectors or duplicated parameters', () => {
    expect(ownerControlsView(new URLSearchParams('view=invites'))).toBe('invites');
    expect(ownerControlsView(new URLSearchParams('view=account'))).toBe('account');
    for (const query of ['view=admin', 'view=invites&owner=other', 'view=account&view=account', '']) expect(ownerControlsView(new URLSearchParams(query))).toBeNull();
  });
  it('projects only safe issued rows and counts expired, used and revoked toward five', async () => {
    const { deps, auth } = setup();
    auth.memberInvites.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ ...row, used_at: i === 0 ? row.created_at : null, revoked_at: i === 1 ? row.created_at : null, code: 'never-project', code_hash: 'never-project' })));
    const result = await ownerControlsRead('invites', deps), body = await result.json();
    expect(body).toMatchObject({ version: 1, view: 'invites', state: 'available', data: { issued: 5, limit: 5, creation_available: false, expiry_days: 14 } });
    expect(JSON.stringify(body)).not.toContain('never-project');
    expect(auth.memberInvites).toHaveBeenCalledWith('trusted-owner');
    expect(result.headers.get('cache-control')).toContain('no-store');
  });
  it('reports unavailable reads rather than an empty list or an enabled delete', async () => {
    const { deps, auth } = setup();
    auth.memberInvites.mockRejectedValue(new Error('private database detail'));
    expect((await ownerControlsRead('invites', deps)).status).toBe(503);
    deps.auth = null;
    expect((await ownerControlsRead('account', deps)).status).toBe(503);
  });
});
describe('owner invites view', () => {
  it('is read only: a creation request is refused before any read, receipt or write', async () => {
    const { deps, auth, put } = setup(), request = await form(deps);
    auth.memberInvites.mockClear();
    const refused = await ownerControlsAction(request, deps);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'invalid_action' });
    expect(auth.memberInvites).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});
describe('owner account removal actions', () => {
  it('requires deliberate confirmation and preserves existing directory then owner-storage deletion order', async () => {
    const { deps, auth, put, stored } = setup(), request = await form(deps, 'account');
    request.delete('confirmation'); expect((await ownerControlsAction(request, deps)).status).toBe(400);
    expect(auth.deleteOwner).not.toHaveBeenCalled(); request.set('confirmation', 'DELETE');
    const result = await ownerControlsAction(request, deps), body = await result.json();
    expect(body).toMatchObject({ receipt: { state: 'recorded', signed_out: true } });
    expect(JSON.stringify(body)).toContain('does not verify that every retained copy or file byte has been purged');
    expect(auth.deleteOwner).toHaveBeenCalledWith('trusted-owner');
    expect(vi.mocked(deps.eraseOwnerStorage).mock.invocationCallOrder[0]).toBeGreaterThan(auth.deleteOwner.mock.invocationCallOrder[0]!);
    expect(vi.mocked(deps.purgeOwnerFiles).mock.invocationCallOrder[0]).toBeLessThan(auth.deleteOwner.mock.invocationCallOrder[0]!);
    expect(put).toHaveBeenCalledTimes(1); expect(stored.size).toBe(0);
  });
  it('removes stored files first and, if they cannot be confirmed removed, deletes nothing and records a rejection that a new request can retry', async () => {
    const { deps, auth, stored } = setup(); vi.mocked(deps.purgeOwnerFiles).mockResolvedValue(false);
    const result = await ownerControlsAction(await form(deps, 'account'), deps), body = await result.json() as { receipt: { state: string; signed_out?: boolean } };
    expect(result.status).toBe(503);
    expect(body).toMatchObject({ receipt: { state: 'rejected' }, duplicate: false });
    expect(body.receipt.signed_out).toBeUndefined();
    expect(auth.deleteOwner).not.toHaveBeenCalled(); expect(deps.eraseOwnerStorage).not.toHaveBeenCalled();
    expect(stored.size).toBe(1);
    vi.mocked(deps.purgeOwnerFiles).mockResolvedValue(true);
    const retry = await form(deps, 'account'); retry.set('request_id', 'request-00002');
    expect((await ownerControlsAction(retry, deps)).status).toBe(200);
    expect(auth.deleteOwner).toHaveBeenCalledTimes(1);
  });
  it('treats a throwing file purge like an unconfirmed one', async () => {
    const { deps, auth } = setup(); vi.mocked(deps.purgeOwnerFiles).mockRejectedValue(new Error('private bucket detail'));
    const result = await ownerControlsAction(await form(deps, 'account'), deps);
    expect(result.status).toBe(503);
    expect(JSON.stringify(await result.json())).not.toContain('private bucket detail');
    expect(auth.deleteOwner).not.toHaveBeenCalled();
  });
  it('keeps refused deletion distinct from partial local removal, without certifying purge', async () => {
    const { deps, auth } = setup(); auth.deleteOwner.mockResolvedValue(false);
    expect((await ownerControlsAction(await form(deps, 'account'), deps)).status).toBe(409);
    expect(deps.eraseOwnerStorage).not.toHaveBeenCalled();
    const next = setup(); vi.mocked(next.deps.eraseOwnerStorage).mockRejectedValue(new Error('private storage error'));
    const body = await (await ownerControlsAction(await form(next.deps, 'account'), next.deps)).json();
    expect(body).toMatchObject({ receipt: { state: 'incomplete', signed_out: true } });
    expect(JSON.stringify(body)).not.toContain('private storage error');
    expect(JSON.stringify(body)).toContain('not certified purged');
  });
});
