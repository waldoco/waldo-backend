import { describe, expect, it } from 'vitest';
import { renderMemberInvites } from '../src/channels/console-invites';

describe('member invites', () => {
  it('lists issued invites, escapes source data and offers no way to create one', () => {
    const html = renderMemberInvites([{ email: '<b>@test.invalid', created_at: '2026-09-28T01:00:00Z', expires_at: new Date(Date.now() + 86_400_000).toISOString(), used_at: null, revoked_at: null }]);
    expect(html).toContain('<td>Pending</td>');
    expect(html).not.toContain('<b>@test.invalid');
    expect(html).toContain('&#60;b&#62;@test.invalid');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('invite.member');
  });
});
