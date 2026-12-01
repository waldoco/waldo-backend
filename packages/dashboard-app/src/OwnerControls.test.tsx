import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountRemoval, fetchOwnerControls, MemberInvites, memberInviteStatus, OwnerChangeError, OwnerReceipt, readOwnerControls, readOwnerResult, submitOwnerControl, type OwnerRead } from './OwnerControls';
const revision = 'a'.repeat(64);
const row = { email: '<script>recipient</script>', created_at: '2026-10-01T00:00:00Z', expires_at: '2026-10-15T00:00:00Z', used_at: null as string | null, revoked_at: null as string | null };
const wire = (view: 'invites' | 'account' = 'invites') => ({ version: 1, state: 'available', view, csrf: 'session-csrf', revision, data: view === 'invites' ? { issued: 1, limit: 5, creation_available: true, expiry_days: 14, invites: [row] } : { deletion_available: true } });
const recorded = () => ({ duplicate: false, receipt: { state: 'recorded', message: 'Account removal was recorded.' } });
afterEach(() => vi.unstubAllGlobals());
describe('issued member invites', () => {
  it('lists escaped history, says new invites are no longer issued and offers no way to create one', () => {
    const record = readOwnerControls(wire(), 'invites') as Extract<OwnerRead, { view: 'invites' }>;
    const html = renderToStaticMarkup(<MemberInvites record={record}/>);
    expect(html).toContain('no longer issues new invites');
    expect(html).toContain('&lt;script&gt;recipient&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('>Resend');
  });
  it('preserves used/revoked/expired/pending distinctions without claiming delivery', () => {
    expect(memberInviteStatus({ ...row, used_at: row.created_at, revoked_at: row.created_at }, 0)).toBe('Used');
    expect(memberInviteStatus({ ...row, revoked_at: row.created_at }, 0)).toBe('Revoked');
    expect(memberInviteStatus(row, Date.parse('2026-10-16'))).toBe('Expired');
    expect(memberInviteStatus(row, Date.parse('2026-10-02'))).toBe('Pending');
  });
  it('drops secret fields and refuses inconsistent quota or an unsupported read', () => {
    const raw = wire();
    expect(JSON.stringify(readOwnerControls({ ...raw, owner: 'other', data: { ...raw.data, code_hash: 'secret', invites: [{ ...row, raw_code: 'secret' }] } }, 'invites'))).not.toContain('secret');
    expect(() => readOwnerControls({ ...raw, data: { ...raw.data, issued: 5 } }, 'invites')).toThrow();
    expect(() => readOwnerControls({ ...raw, state: 'unavailable' }, 'invites')).toThrow();
    expect(() => readOwnerControls(raw, 'account')).toThrow();
  });
  it('never carries or renders an invite code from a response', () => {
    const result = readOwnerResult({ ...recorded(), invite: { email: 'recipient@example.com', code: 'ABCDEFGHJKLMNPQRSTU2', link: 'https://console.example/console/signup#invite=ABCDEFGHJKLMNPQRSTU2', expiry_days: 14 } });
    expect(JSON.stringify(result)).not.toContain('ABCDEFGHJKLMNPQRSTU2');
    const replay = renderToStaticMarkup(<OwnerReceipt result={{ duplicate: true, receipt: { state: 'recorded', message: 'Recorded.' } }}/>);
    expect(replay).toContain('same request did not run again');
  });
});
describe('account removal', () => {
  it('requires typed deliberate confirmation and never claims every retained byte is purged', () => {
    const record = readOwnerControls(wire('account'), 'account') as Extract<OwnerRead, { view: 'account' }>;
    const html = renderToStaticMarkup(<AccountRemoval record={record} busy={false} blocked={false} onSubmit={() => {}}/>);
    expect(html).toContain('Type DELETE to confirm'); expect(html).toContain('disabled=""'); expect(html).toContain('cannot be undone'); expect(html).toContain('retained copies are not certified purged');
    const receipt = renderToStaticMarkup(<OwnerReceipt result={{ duplicate: false, receipt: { state: 'incomplete', signed_out: true, message: 'Local removal could not be confirmed.' } }}/>);
    expect(receipt).toContain('Local removal could not be confirmed'); expect(receipt).toContain('/console/signin');
  });
});
describe('owner control transport', () => {
  it('uses owner-scoped no-store reads with cancellation and an explicit sign-in state', async () => {
    const mock = vi.fn(async () => Response.json(wire())); vi.stubGlobal('fetch', mock);
    const signal = new AbortController().signal;
    expect(await fetchOwnerControls('invites', signal)).toMatchObject({ view: 'invites' });
    expect(mock).toHaveBeenCalledWith('/console/dashboard/api/v1/owner?view=invites', expect.objectContaining({ credentials: 'same-origin', signal, cache: 'no-store' }));
    mock.mockResolvedValue(new Response(null, { status: 401 })); await expect(fetchOwnerControls('invites', signal)).rejects.toThrow('Sign in');
  });
  it('sends fixed revision-bound actions and distinguishes refused from unknown results without exposing raw errors', async () => {
    const mock = vi.fn(async () => Response.json(recorded())); vi.stubGlobal('fetch', mock);
    const attempt = { record: readOwnerControls(wire('account'), 'account'), value: '', confirmation: 'DELETE', id: 'request-00001' };
    expect((await submitOwnerControl(attempt)).receipt.state).toBe('recorded');
    const calls = mock.mock.calls as unknown as [string, RequestInit][];
    const form = calls[0]![1].body as FormData;
    expect(calls[0]![0]).toBe('/console/dashboard/api/v1/owner/actions');
    expect(form.get('csrf')).toBe('session-csrf'); expect(form.get('revision')).toBe(revision); expect(form.get('request_id')).toBe(attempt.id); expect(form.has('owner')).toBe(false); expect(form.get('action')).toBe('account.delete');
    mock.mockResolvedValue(Response.json({ error: 'stale_read', private_detail: 'secret' }, { status: 409 }));
    await expect(submitOwnerControl(attempt)).rejects.toBeInstanceOf(OwnerChangeError);
    mock.mockResolvedValue(Response.json({ error: 'secret' }, { status: 503 }));
    await expect(submitOwnerControl(attempt)).rejects.toThrow('outcome could not be confirmed');
  });
});
