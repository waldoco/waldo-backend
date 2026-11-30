import { describe, expect, it } from 'vitest';
import { googleClient } from '../src/connectors/google';

const t0 = Date.parse('2026-09-23T04:00:00Z');

describe('update cards', () => {

  it('reads calendar changes with updatedMin and deleted events, and inbox mail of every tab since a time', async () => {
    const urls: string[] = [];
    const fetcher = (async (input: string) => {
      urls.push(input);
      if (input.startsWith('https://oauth2')) return Response.json({ access_token: 'a' });
      if (input.includes('/events?')) return Response.json({ kind: 'calendar#events', items: [{ id: 'x', status: 'cancelled', created: '2026-09-01T00:00:00Z' }] });
      if (input.includes('/messages?')) return Response.json({ messages: [{ id: 'm1' }] });
      return Response.json({ snippet: 'hi', internalDate: String(t0), payload: { headers: [{ name: 'From', value: 'A <a@x.test>' }, { name: 'Subject', value: 'Hello' }] } });
    }) as unknown as typeof fetch;
    const client = googleClient({ clientId: 'c', clientSecret: 's', redirectUri: 'https://r.test' }, { refresh_token: 'r' }, fetcher);
    expect(await client.changedEvents(t0, t0, t0 + 1000)).toEqual([{ id: 'x', title: '(no title)', start: '', end: '', all_day: true, status: 'cancelled', created: '2026-09-01T00:00:00Z' }]);
    expect(await client.newMail(t0, 5)).toEqual([{ id: 'm1', thread_id: '', from: 'A <a@x.test>', subject: 'Hello', snippet: 'hi', at: new Date(t0).toISOString() }]);
    const events = new URL(urls.find((url) => url.includes('/events?'))!);
    expect([events.searchParams.get('updatedMin'), events.searchParams.get('showDeleted')]).toEqual([new Date(t0).toISOString(), 'true']);
    expect(new URL(urls.find((url) => url.includes('/messages?'))!).searchParams.get('q')).toBe(`in:inbox -in:spam -in:trash after:${t0 / 1000}`);
  });
});
