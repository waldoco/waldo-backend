import { describe, expect, it } from 'vitest';
import { GOOGLE_METHODS, googleClient } from '../src/connectors/google';

// Every address, subject and event here is synthetic.
const app = { clientId: 'test', clientSecret: 'fixture', redirectUri: 'https://example.test/callback' };
type Route = (url: URL, init: RequestInit | undefined) => Response | undefined;
const client = (route: Route) => {
  const urls: URL[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'fixture' });
    urls.push(url);
    return route(url, init) ?? Response.json({ error: { message: 'unexpected' } }, { status: 500 });
  }) as typeof fetch;
  return { urls, client: googleClient(app, { refresh_token: 'fixture' }, fetcher) };
};
const message = (id: string, labels: readonly string[], thread = `t-${id}`) => ({ id, threadId: thread, labelIds: labels });
const metadata = (url: URL) => {
  const id = url.pathname.split('/').pop()!;
  return Response.json({ id, threadId: `t-${id}`, snippet: `snippet ${id}`, internalDate: '1793000000000', payload: { headers: [{ name: 'From', value: `Sender ${id} <${id}@example.test>` }, { name: 'Subject', value: `Subject ${id}` }] } });
};

describe('mailDelta', () => {
  it('reads inbox history from the cursor: new inbox mail of every tab with metadata (not sent or drafts), and label changes, then the new history id', async () => {
    const { urls, client: google } = client((url) => {
      if (url.pathname.endsWith('/history')) {
        return url.searchParams.get('pageToken') === 'p2'
          ? Response.json({ historyId: '120', history: [{ id: '119', labelsRemoved: [{ message: message('m1', ['INBOX']), labelIds: ['UNREAD'] }] }] })
          : Response.json({ historyId: '118', nextPageToken: 'p2', history: [
            { id: '111', messagesAdded: [{ message: message('m1', ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL']) }] },
            { id: '112', messagesAdded: [{ message: message('promo', ['INBOX', 'CATEGORY_PROMOTIONS']) }, { message: message('sent', ['SENT']) }, { message: message('draft', ['DRAFT']) }] },
            { id: '113', labelsAdded: [{ message: message('m0', ['INBOX', 'STARRED']), labelIds: ['STARRED'] }], labelsRemoved: [{ message: message('m9', []), labelIds: ['INBOX'] }] },
          ] });
      }
      if (url.pathname.includes('/messages/')) return metadata(url);
      return undefined;
    });
    const delta = await google.mailDelta!('110', 20);
    expect(delta).toEqual({ state: 'delta', history_id: '120', left_out: 0,
      added: [{ id: 'm1', thread_id: 't-m1', from: 'Sender m1 <m1@example.test>', subject: 'Subject m1', snippet: 'snippet m1', at: new Date(1793000000000).toISOString() },
        { id: 'promo', thread_id: 't-promo', from: 'Sender promo <promo@example.test>', subject: 'Subject promo', snippet: 'snippet promo', at: new Date(1793000000000).toISOString() }],
      labels: [{ message_id: 'm0', thread_id: 't-m0', change: 'starred' }, { message_id: 'm9', thread_id: 't-m9', change: 'archived' }, { message_id: 'm1', thread_id: 't-m1', change: 'read' }] });
    const history = urls.find(url => url.pathname.endsWith('/history'))!;
    expect(history.searchParams.get('startHistoryId')).toBe('110');
    expect(history.searchParams.getAll('historyTypes').sort()).toEqual(['labelAdded', 'labelRemoved', 'messageAdded']);
    expect(urls.filter(url => url.pathname.includes('/messages/')).map(url => url.pathname.split('/').pop())).toEqual(['m1', 'promo']);
  });

  it('caps the messages it opens and says how many it left out, while still moving to the newest history id', async () => {
    const { urls, client: google } = client((url) => {
      if (url.pathname.endsWith('/history')) return Response.json({ historyId: '300', history: [{ id: '201', messagesAdded: ['a', 'b', 'c'].map(id => ({ message: message(id, ['INBOX']) })) }] });
      if (url.pathname.includes('/messages/')) return metadata(url);
      return undefined;
    });
    const delta = await google.mailDelta!('200', 2);
    expect(delta).toMatchObject({ state: 'delta', history_id: '300', left_out: 1 });
    expect(delta.state === 'delta' && delta.added.map(item => item.id)).toEqual(['b', 'c']);
    expect(urls.filter(url => url.pathname.includes('/messages/'))).toHaveLength(2);
  });

  it('past the page cap it reads nothing more and moves to the mailbox\'s current history id as capped, so the gap is read the older way', async () => {
    let pages = 0;
    const { urls, client: google } = client((url) => {
      if (!url.pathname.endsWith('/history')) return undefined;
      pages += 1;
      // Google answers every page with the mailbox's current history id, not the last record's.
      return Response.json({ historyId: '9000', nextPageToken: `p${pages + 1}`, history: [{ id: String(100 + pages), messagesAdded: [{ message: message(`m${pages}`, ['INBOX']) }] }] });
    });
    expect(await google.mailDelta!('100', 20)).toEqual({ state: 'capped', history_id: '9000' });
    expect(pages).toBe(5);
    expect(urls.filter(url => url.pathname.includes('/messages/')), 'nothing is opened from a partial read').toEqual([]);
  });

  it('re-baselines on a cursor Google no longer knows (404): the profile history id, and no changes', async () => {
    const { client: google } = client((url) => {
      if (url.pathname.endsWith('/history')) return Response.json({ error: { code: 404, message: 'Requested entity was not found.' } }, { status: 404 });
      if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: 'owner@example.test', historyId: '999' });
      return undefined;
    });
    expect(await google.mailDelta!('1', 20)).toEqual({ state: 'rebased', history_id: '999' });
  });

  it('starts a mailbox with no cursor from its current history id', async () => {
    const { urls, client: google } = client((url) => url.pathname.endsWith('/profile') ? Response.json({ historyId: '42' }) : undefined);
    expect(await google.mailDelta!(null, 20)).toEqual({ state: 'rebased', history_id: '42' });
    expect(urls.map(url => url.pathname)).toEqual(['/gmail/v1/users/me/profile']);
  });

  it('fails closed on a malformed history page rather than moving the cursor', async () => {
    const { client: google } = client((url) => url.pathname.endsWith('/history') ? Response.json({ historyId: 'not-a-number', history: [] }) : undefined);
    await expect(google.mailDelta!('1', 20)).rejects.toThrow('invalid Gmail history');
  });
});

describe('calendarDelta', () => {
  const event = (id: string, extra: Record<string, unknown> = {}) => ({ id, etag: `"${id}-1"`, status: 'confirmed', summary: `Event ${id}`, created: '2026-11-01T08:00:00Z', updated: '2026-11-03T08:00:00Z',
    start: { dateTime: '2026-11-04T10:00:00Z' }, end: { dateTime: '2026-11-04T11:00:00Z' }, ...extra });

  it('reads changes since the sync token, unbounded in time, marking invites and recurring series', async () => {
    const { urls, client: google } = client((url) => url.pathname.endsWith('/events') ? Response.json({ kind: 'calendar#events', nextSyncToken: 'sync-2', items: [
      event('plain'),
      event('invite', { organizer: { email: 'host@example.test' }, attendees: [{ self: true, responseStatus: 'needsAction' }, { email: 'host@example.test', responseStatus: 'accepted' }] }),
      event('series', { recurrence: ['RRULE:FREQ=WEEKLY'] }),
      { id: 'gone', status: 'cancelled', etag: '"gone-2"' },
      event('block', { extendedProperties: { private: { waldoBlock: 'deep_work' } } }),
      event('spoof', { extendedProperties: { private: { waldoBlock: 'meeting' } } }),
    ] }) : undefined);
    const delta = await google.calendarDelta!('team@group.example.test', 'sync-1', Date.parse('2026-11-02T00:00:00Z'));
    expect(delta.state).toBe('delta');
    if (delta.state !== 'delta') return;
    expect(delta.sync_token).toBe('sync-2');
    expect(delta.events.map(item => [item.id, item.status, item.invite ?? false, item.series ?? false, item.etag])).toEqual([
      ['plain', 'confirmed', false, false, '"plain-1"'], ['invite', 'confirmed', true, false, '"invite-1"'], ['series', 'confirmed', false, true, '"series-1"'], ['gone', 'cancelled', false, false, '"gone-2"'],
      ['block', 'confirmed', false, false, '"block-1"'], ['spoof', 'confirmed', false, false, '"spoof-1"']]);
    expect(delta.events.map(item => item.waldo_block ?? null)).toEqual([null, null, null, null, 'deep_work', null]);
    expect(delta.events[0]).toMatchObject({ updated: '2026-11-03T08:00:00Z' });
    const read = urls[0]!;
    expect(read.pathname).toBe('/calendar/v3/calendars/team%40group.example.test/events');
    expect(read.searchParams.get('syncToken')).toBe('sync-1');
    expect(read.searchParams.has('timeMin')).toBe(false);
    expect(read.searchParams.get('showDeleted')).toBe('true');
    expect(read.searchParams.get('singleEvents')).toBe('false');
  });

  it('re-baselines from the window start on an invalid token (410), keeping the new token and returning the full read as resync', async () => {
    const { urls, client: google } = client((url) => {
      if (url.searchParams.has('syncToken')) return Response.json({ error: { code: 410, message: 'Sync token is no longer valid, a full sync is required.' } }, { status: 410 });
      return url.searchParams.get('pageToken') === 'more'
        ? Response.json({ kind: 'calendar#events', nextSyncToken: 'fresh', items: [event('b')] })
        : Response.json({ kind: 'calendar#events', nextPageToken: 'more', items: [event('a')] });
    });
    const from = Date.parse('2026-11-02T00:00:00Z');
    const found = await google.calendarDelta!('primary', 'stale', from);
    expect(found).toMatchObject({ state: 'rebased', sync_token: 'fresh' });
    expect(found.state === 'rebased' ? found.resync?.map(event => event.id) : null).toEqual(['a', 'b']);
    expect(urls[1]!.searchParams.get('timeMin')).toBe(new Date(from).toISOString());
    expect(urls[1]!.searchParams.has('syncToken')).toBe(false);
  });

  it('starts a calendar with no token from a baseline, and gives up past the page cap rather than read without end', async () => {
    let pages = 0;
    const { client: google } = client(() => { pages += 1; return Response.json({ kind: 'calendar#events', nextPageToken: `p${pages}`, items: [] }); });
    expect(await google.calendarDelta!('primary', null, Date.parse('2026-11-02T00:00:00Z'))).toEqual({ state: 'capped' });
    expect(pages).toBe(8);
  });

  it('is reachable through the connector proxy', () => {
    expect(GOOGLE_METHODS).toEqual(expect.arrayContaining(['mailDelta', 'calendarDelta']));
  });
});

describe('mailFactsPage', () => {
  it('returns every new message on any label but spam and trash, page by page, with labels and history id', async () => {
    const { urls, client: google } = client((url) => {
      if (url.pathname.endsWith('/history')) return url.searchParams.get('pageToken') === 'p2'
        ? Response.json({ historyId: '130', history: [{ id: '125', messagesAdded: [{ message: message('late', ['Label_3']) }] }] })
        : Response.json({ historyId: '130', nextPageToken: 'p2', history: [
          { id: '121', messagesAdded: [{ message: message('promo', ['INBOX', 'CATEGORY_PROMOTIONS']) }, { message: message('spam', ['SPAM']) }, { message: message('sent', ['SENT']) }] },
          { id: '122', messagesAdded: [{ message: message('moved', ['INBOX']) }, { message: message('gone', ['INBOX']) }] },
        ] });
      if (url.pathname.endsWith('/messages/gone')) return Response.json({ error: { code: 404, message: 'Requested entity was not found.' } }, { status: 404 });
      if (url.pathname.endsWith('/messages/moved')) return Response.json({ id: 'moved', threadId: 't-moved', labelIds: ['TRASH'], payload: { headers: [] } });
      if (url.pathname.includes('/messages/')) { const id = url.pathname.split('/').pop()!; return Response.json({ id, threadId: `t-${id}`, snippet: `snippet ${id}`, internalDate: '1793000000000', labelIds: id === 'promo' ? ['INBOX', 'CATEGORY_PROMOTIONS'] : ['Label_3'], payload: { headers: [{ name: 'From', value: `S <${id}@example.test>` }, { name: 'Subject', value: `Subject ${id}` }] } }); }
      return undefined;
    });
    const first = await google.mailFactsPage!('120');
    expect(first).toMatchObject({ state: 'page', next_page_token: 'p2', history_id: '130', items: [{ id: 'promo', labels: ['INBOX', 'CATEGORY_PROMOTIONS'], history_id: '121', subject: 'Subject promo' }, { id: 'sent' }] });
    const second = await google.mailFactsPage!('120', 'p2');
    expect(second).toMatchObject({ state: 'page', next_page_token: null, items: [{ id: 'late', labels: ['Label_3'], history_id: '125' }] });
    expect(urls.find(url => url.pathname.endsWith('/history'))!.searchParams.getAll('historyTypes').sort()).toEqual(['labelAdded', 'labelRemoved', 'messageAdded']);
    expect(GOOGLE_METHODS).toContain('mailFactsPage');
  });

  it('rebases a cursor Google no longer knows', async () => {
    const { client: google } = client((url) => url.pathname.endsWith('/history') ? Response.json({ error: { code: 404 } }, { status: 404 }) : url.pathname.endsWith('/profile') ? Response.json({ historyId: '900' }) : undefined);
    expect(await google.mailFactsPage!('1')).toEqual({ state: 'rebased', history_id: '900' });
  });
});

// Owner ruling, 30 November 2026 (CONTEXT_SWEEP N28, N30): mail reads cover every inbox tab, each mail with its labels, and
// an event's description reaches Waldo whole.
describe('whole reads', () => {
  it('new mail is every inbox tab but spam and trash, each with its Gmail labels', async () => {
    const { urls, client: google } = client((url) => {
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'bill' }] });
      if (url.pathname.includes('/messages/')) return Response.json({ id: 'bill', threadId: 't-bill', snippet: 'Your bill', internalDate: '1793000000000', labelIds: ['INBOX', 'CATEGORY_UPDATES'], payload: { headers: [{ name: 'From', value: 'Power Co <bills@example.test>' }, { name: 'Subject', value: 'November bill' }] } });
      return undefined;
    });
    expect(await google.newMail!(1_793_000_000_000, 10)).toMatchObject([{ id: 'bill', labels: ['INBOX', 'CATEGORY_UPDATES'] }]);
    expect(urls.find(url => url.pathname.endsWith('/messages'))!.searchParams.get('q')).toBe('in:inbox -in:spam -in:trash after:1793000000');
  });

  it('an event description of any length comes back whole', async () => {
    const agenda = `${'Agenda item with the dial-in and the pre-reads. '.repeat(120)}Last item.`;
    const { client: google } = client((url) => url.pathname.endsWith('/events')
      ? Response.json({ kind: 'calendar#events', items: [{ id: 'e1', status: 'confirmed', summary: 'Board meeting', description: agenda, start: { dateTime: '2026-12-02T09:00:00Z' }, end: { dateTime: '2026-12-02T10:00:00Z' } }] })
      : undefined);
    const page = await google.calendarPage!('primary', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z', 10, false);
    expect(page.events[0]!.description).toBe(agenda);
  });
});
