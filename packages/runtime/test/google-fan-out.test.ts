import { describe, expect, it } from 'vitest';
import { GOOGLE_CONCURRENCY, googleClient, GoogleError } from '../src/connectors/google';

// Gmail answers 429 "too many concurrent requests" when one owner's reads all start at once. Synthetic mail only.
const app = { clientId: 'c', clientSecret: 's', redirectUri: 'https://example.invalid' };
const metadata = (id: string) => Response.json({ id, threadId: `t-${id}`, internalDate: '1791417600000', payload: { headers: [{ name: 'From', value: 'sender@example.test' }, { name: 'Subject', value: 'Notes' }] } });
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 1));

describe('a Gmail page of many messages', () => {
  it('never has more than the cap of requests in flight, and still reads every message', async () => {
    let inFlight = 0, peak = 0;
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3599 });
      if (!url.includes('/messages/')) return Response.json({ messages: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}` })) });
      inFlight++; peak = Math.max(peak, inFlight);
      await settle();
      inFlight--;
      return metadata(url.split('/messages/')[1]!.split('?')[0]!);
    }) as typeof fetch;
    const items = await googleClient(app, { refresh_token: 'r' }, fetcher).searchMail('from:sender', 40);
    expect(items).toHaveLength(40);
    expect(peak).toBe(GOOGLE_CONCURRENCY);
  });
});

describe('a 429 from Gmail', () => {
  const answering = (answers: Response[], seen: string[]) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('oauth2')) return Response.json({ access_token: 'a', expires_in: 3599 });
    seen.push(`${init?.method ?? 'GET'} ${url}`);
    return answers.shift()!;
  }) as typeof fetch;
  const busy = (retryAfter?: string) => Response.json({ error: { code: 429, message: 'Too many concurrent requests for user.' } }, { status: 429, headers: retryAfter ? { 'retry-after': retryAfter } : {} });

  it('a read backs off and tries again, waiting what Google asks', async () => {
    const seen: string[] = [], waits: number[] = [];
    const client = googleClient(app, { refresh_token: 'r' }, answering([busy('2'), Response.json({ messages: [] })], seen), undefined, undefined, { wait: async (ms) => { waits.push(ms); } });
    await expect(client.searchMail('from:sender', 5)).resolves.toEqual([]);
    expect(seen).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it('a read that keeps getting 429 stops after its retries and says 429', async () => {
    const seen: string[] = [], waits: number[] = [];
    const client = googleClient(app, { refresh_token: 'r' }, answering([busy(), busy(), busy(), busy()], seen), undefined, undefined, { wait: async (ms) => { waits.push(ms); } });
    const failure = await client.searchMail('from:sender', 5).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GoogleError);
    expect((failure as GoogleError).status).toBe(429);
    expect(seen).toHaveLength(3);
    expect(waits).toHaveLength(2);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
  });

  it('a Retry-After longer than the backoff allows is not waited out', async () => {
    const seen: string[] = [], waits: number[] = [];
    const client = googleClient(app, { refresh_token: 'r' }, answering([busy('120')], seen), undefined, undefined, { wait: async (ms) => { waits.push(ms); } });
    await expect(client.searchMail('from:sender', 5)).rejects.toMatchObject({ status: 429 });
    expect(seen).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('a write is never retried here: its intent ledger owns its retries', async () => {
    const seen: string[] = [], waits: number[] = [];
    const client = googleClient(app, { refresh_token: 'r' }, answering([busy('1'), Response.json({ id: 'x' })], seen), undefined, undefined, { wait: async (ms) => { waits.push(ms); } });
    await expect(client.sendRaw('raw')).rejects.toMatchObject({ status: 429 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^POST /);
    expect(waits).toEqual([]);
  });
});
