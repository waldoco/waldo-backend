import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSignup } from '../src/channels/console-signup';

// Sign-up is open and starts in the app. Every console sign-up address an old invite link or a half-finished invite signup can
// reach lands on the page that points to the app: no code check, no email code, no directory call, and the old progress
// cookie is cleared.
const fetcher = vi.fn(async () => new Response('unexpected', { status: 500 }));
afterEach(() => { vi.unstubAllGlobals(); fetcher.mockClear(); });
const OLD_PROGRESS = 'waldo_signup=v1.synthetic-progress';
const form = (path: string, fields: Record<string, string>) => new Request(`https://w.test${path}`, {
  method: 'POST', headers: { origin: 'https://w.test', cookie: OLD_PROGRESS, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
});

describe('console sign-up', () => {
  it.each(['GET', 'HEAD'])('serves %s as a pointer to the app', async method => {
    vi.stubGlobal('fetch', fetcher);
    const response = await handleSignup(new Request('https://w.test/console/signup', { method, headers: { cookie: OLD_PROGRESS } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(response.headers.get('set-cookie')).toContain('waldo_signup=; Path=/console/signup');
    expect(fetcher).not.toHaveBeenCalled();
    if (method === 'GET') {
      const html = await response.text();
      expect(html).toContain('Waldo starts in the app');
      expect(html).not.toMatch(/invite/i);
      expect(html).not.toContain('<form');
      expect(html).toContain('<a href="/console/signin">');
      expect(html).not.toMatch(/src="https?:/);
      expect(html).toContain('<a href="https://www.heywaldo.in/terms">Terms of Use</a>');
      expect(html).toContain('<a href="https://www.heywaldo.in/privacy">Privacy Policy</a>');
    }
  });

  it('opens an old invite link, fragment and all, on the same page', async () => {
    const response = await handleSignup(new Request('https://w.test/console/signup?restart=1#email=a%40example.test&invite=ABCDEFGHJKLMNPQRSTUV'));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Waldo starts in the app');
  });

  it.each([
    ['/console/signup/send', { email: 'new@example.test', invite: 'ABCDEFGHJKLMNPQRSTUV' }],
    ['/console/signup/verify', { csrf: 'x', code: '123456' }],
    ['/console/signup/resend', { csrf: 'x' }],
    ['/console/signup/phone', { csrf: 'x', name: 'Ana', phone: '+919876543210' }],
    ['/console/signup/complete', { csrf: 'x', name: 'Ana', phone: '+919876543210' }],
    ['/console/signup/welcome', {}],
    ['/console/signup/anything-else', {}],
  ])('sends a post to %s back to the app pointer without reading it', async (path, fields) => {
    vi.stubGlobal('fetch', fetcher);
    const response = await handleSignup(form(path, fields));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/console/signup');
    expect(response.headers.get('set-cookie')).toContain('waldo_signup=; Path=/console/signup');
    expect(response.headers.get('set-cookie')).not.toMatch(/waldo_owner=|waldo_console=/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('serves a GET to an old step address as the app pointer, not a 404', async () => {
    for (const path of ['/console/signup/welcome', '/console/signup/send', '/console/signup/complete']) {
      const response = await handleSignup(new Request(`https://w.test${path}`));
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toContain('Waldo starts in the app');
    }
  });
});
