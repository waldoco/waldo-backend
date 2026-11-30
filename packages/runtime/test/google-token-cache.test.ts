import { describe, expect, it, vi } from 'vitest';
import { accessTokenCache, cachedGoogleBearer, googleClient, GoogleError } from '../src/connectors/google';

// The connector proxy keeps one cache for its isolate, so a grant's access token serves every call until shortly before
// Google says it expires, instead of a refresh per call. Synthetic grants only.
const app = { clientId: 'c', clientSecret: 's', redirectUri: '' };
const from = '2026-10-01T00:00:00Z', to = '2026-10-02T00:00:00Z';

const google = (opts: { expiresIn?: number; unauthorizedToken?: string } = {}) => {
  const seen = { refreshes: 0, bearers: [] as string[] };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === 'https://oauth2.googleapis.com/token') {
      seen.refreshes++;
      return Response.json({ access_token: `access-${seen.refreshes}`, ...(opts.expiresIn !== undefined ? { expires_in: opts.expiresIn } : {}) });
    }
    const bearer = new Headers(init?.headers).get('authorization')!.slice('Bearer '.length);
    seen.bearers.push(bearer);
    return bearer === opts.unauthorizedToken ? Response.json({ error: { code: 401, message: 'Invalid Credentials' } }, { status: 401 }) : Response.json({ items: [] });
  }) as typeof fetch;
  return { seen, fetcher };
};

describe('a shared access-token cache', () => {
  it('clients for the same grant on separate calls refresh once while the token is live', async () => {
    const tokens = accessTokenCache();
    const { seen, fetcher } = google({ expiresIn: 3599 });
    for (let call = 0; call < 3; call++) await googleClient(app, { refresh_token: 'grant-a' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    expect(seen.refreshes).toBe(1);
    expect(seen.bearers).toEqual(['access-1', 'access-1', 'access-1']);
  });

  it('a token is refreshed again once it is within five minutes of the expiry Google gave', async () => {
    let clock = 1_000_000;
    const tokens = accessTokenCache(500, () => clock);
    const { seen, fetcher } = google({ expiresIn: 600 });
    const read = () => googleClient(app, { refresh_token: 'grant-a' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    await read();
    clock += 4 * 60_000;
    await read();
    expect(seen.refreshes).toBe(1);
    clock += 2 * 60_000;
    await read();
    expect(seen.refreshes).toBe(2);
  });

  it('another grant never gets this grant\'s token', async () => {
    const tokens = accessTokenCache();
    const { seen, fetcher } = google({ expiresIn: 3599 });
    await googleClient(app, { refresh_token: 'grant-a' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    await googleClient(app, { refresh_token: 'grant-b' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    expect(seen.bearers).toEqual(['access-1', 'access-2']);
  });

  it('holds at most its bound of grants, dropping the oldest', async () => {
    const tokens = accessTokenCache(2);
    const { seen, fetcher } = google({ expiresIn: 3599 });
    for (const grant of ['grant-a', 'grant-b', 'grant-c', 'grant-a']) await googleClient(app, { refresh_token: grant }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    expect(seen.refreshes).toBe(4);
  });

  it('a cached token Google refuses is dropped and the call runs once more on a fresh one, with no reconnect reported', async () => {
    const tokens = accessTokenCache();
    const health = vi.fn();
    const opts: { expiresIn: number; unauthorizedToken?: string } = { expiresIn: 3599 };
    const { seen, fetcher } = google(opts);
    await googleClient(app, { refresh_token: 'grant-a' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    opts.unauthorizedToken = 'access-1';
    await googleClient(app, { refresh_token: 'grant-a' }, fetcher, health, undefined, { tokens }).events(from, to, 1, false);
    expect(seen.bearers).toEqual(['access-1', 'access-1', 'access-2']);
    expect(health.mock.calls).toEqual([['']]);
  });

  it('a fresh token Google refuses is not kept, so the next call refreshes', async () => {
    const tokens = accessTokenCache();
    const { seen, fetcher } = google({ expiresIn: 3599, unauthorizedToken: 'access-1' });
    const read = () => googleClient(app, { refresh_token: 'grant-a' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    await expect(read()).rejects.toMatchObject({ status: 401 });
    await read();
    expect(seen.bearers).toEqual(['access-1', 'access-2']);
  });

  it('a fresh token Google refuses is a real 401 and is not retried', async () => {
    const { seen, fetcher } = google({ expiresIn: 3599, unauthorizedToken: 'access-1' });
    const failure = await googleClient(app, { refresh_token: 'grant-a' }, fetcher).events(from, to, 1, false).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GoogleError);
    expect((failure as GoogleError).status).toBe(401);
    expect(seen.bearers).toEqual(['access-1']);
  });

  it('a dropped grant is refreshed on its next use', async () => {
    const tokens = accessTokenCache();
    const { seen, fetcher } = google({ expiresIn: 3599 });
    const read = () => googleClient(app, { refresh_token: 'grant-a' }, fetcher, undefined, undefined, { tokens }).events(from, to, 1, false);
    await read();
    await tokens.drop('grant-a');
    await read();
    expect(seen.refreshes).toBe(2);
  });
});

describe('a raw bearer from the shared cache (MCP and Drive reads)', () => {
  const refused = (error: unknown) => error instanceof Error && error.message === 'refused 401';
  it('reuses the token, and on a refusal of a cached one drops it and runs once more', async () => {
    const tokens = accessTokenCache();
    const { seen, fetcher } = google({ expiresIn: 3599 });
    const used: string[] = [];
    const run = (fail: string | null) => cachedGoogleBearer(tokens, app, 'grant-a', fetcher, async (bearer) => {
      const token = await bearer();
      used.push(token);
      if (token === fail) throw new Error('refused 401');
      return token;
    }, refused);
    await expect(run(null)).resolves.toBe('access-1');
    await expect(run('access-1')).resolves.toBe('access-2');
    expect(used).toEqual(['access-1', 'access-1', 'access-2']);
    expect(seen.refreshes).toBe(2);
  });

  it('a refusal of a freshly minted token is thrown as it is', async () => {
    const tokens = accessTokenCache();
    const { fetcher } = google({ expiresIn: 3599 });
    let runs = 0;
    await expect(cachedGoogleBearer(tokens, app, 'grant-a', fetcher, async (bearer) => { runs++; await bearer(); throw new Error('refused 401'); }, refused)).rejects.toThrow('refused 401');
    expect(runs).toBe(1);
  });
});
