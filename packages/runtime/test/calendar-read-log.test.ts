import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryCalendarArgsSchema } from '@waldo/contracts';
import { googleClient } from '../src/connectors/google';
import { googleHandlers } from '../src/tools/live/google';

const app = { clientId: 'fixture', clientSecret: 'fixture', redirectUri: 'https://example.test/callback' };
const account = { connection_id: 'personal-connection', email: 'owner@example.test' };
const clock = { timezone: 'UTC', now: () => new Date('2026-10-10T00:00:00Z') };
const desk = { propose: async () => '', proposeSendEmail: async () => '', record: () => {} };
const TEAM = 'team@group.calendar.google.com';
const event = (id: string, hour: number) => ({ id, summary: `Board review ${id}`, start: { dateTime: `2026-10-10T${String(hour).padStart(2, '0')}:00:00Z` }, end: { dateTime: `2026-10-10T${String(hour).padStart(2, '0')}:30:00Z` } });

type Account = Readonly<{ connection_id: string | null; email: string | null }>;
const read = async (args: Record<string, unknown>, respond: (url: URL) => unknown, owner: Account = account) => {
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'fixture' });
    const answer = respond(url);
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof fetch;
  const client = googleClient(app, { refresh_token: 'grant' }, fetcher, undefined, owner);
  const handler = googleHandlers({ client: async () => client } as never, desk, clock).find(h => h.name === 'query_calendar')!;
  return await handler.handle(queryCalendarArgsSchema.parse(args)) as { ok: boolean; data?: { next_page_token: string | null } };
};
const providerFails = (status: number) => () => Response.json({ error: { code: status, message: `provider says ${status} for ${TEAM}` } }, { status });

let log: ReturnType<typeof vi.spyOn>;
const lines = () => (log.mock.calls as unknown[][]).map(([line]) => String(line));
const readLines = () => lines().flatMap(line => { try { const parsed = JSON.parse(line); return parsed.hop === 'calendar_read' ? [parsed] : []; } catch { return []; } });
afterEach(() => vi.restoreAllMocks());

describe('the calendar read log line', () => {
  it('logs nothing for a successful read: any window, calendar, page, account or a calendar listing', async () => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const window = { date_range: { from: '2026-10-10T00:00:00Z', to: '2026-10-11T00:00:00Z' }, limit: 1 };
    expect((await read({}, () => ({ kind: 'calendar#events', items: [event('a', 9)] }))).ok).toBe(true);
    const first = await read({ ...window, calendar_id: TEAM }, () => ({ kind: 'calendar#events', items: [event('d', 9)], nextPageToken: 'provider-next' }));
    expect((await read({ ...window, calendar_id: TEAM, page_token: first.data!.next_page_token }, () => ({ kind: 'calendar#events', items: [] }))).ok).toBe(true);
    expect((await read({ calendar_id: 'primary' }, () => ({ kind: 'calendar#events', items: [] }), { connection_id: null, email: null })).ok).toBe(true);
    await read({ operation: 'list_calendars' }, () => ({ kind: 'calendar#calendarList', items: [{ id: TEAM, summary: 'Team', accessRole: 'reader', selected: true }] }));
    expect(readLines()).toEqual([]);
  });

  it('logs a failed read by its operation and result code, and never the provider\'s words, the calendar or the account', async () => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect((await read({ calendar_id: TEAM }, providerFails(500))).ok).toBe(false);
    expect((await read({}, providerFails(401))).ok).toBe(false);
    expect((await read({ operation: 'list_calendars' }, providerFails(503))).ok).toBe(false);
    const unreadable = { client: async () => ({ account, calendarPage: async () => ({ events: [], next_page_token: null, fetched_count: 0, account, observed_at: '2026-10-10T00:00:00Z', undeclared_field: TEAM }) }) };
    const handler = googleHandlers(unreadable as never, desk, clock).find(h => h.name === 'query_calendar')!;
    expect(await handler.handle(queryCalendarArgsSchema.parse({ calendar_id: TEAM }))).toMatchObject({ ok: false, code: 'rejected' });
    expect(readLines()).toEqual([
      { hop: 'calendar_read', ok: false, code: 'op_events:transient' },
      { hop: 'calendar_read', ok: false, code: 'op_events:auth_failed:reauth_needed' },
      { hop: 'calendar_read', ok: false, code: 'op_calendars:transient' },
      { hop: 'calendar_read', ok: false, code: 'op_events:unreadable_answer' },
    ]);
    for (const line of readLines()) expect(line.code).toMatch(/^[a-z0-9_:]{1,64}$/);
    for (const line of lines()) for (const secret of [TEAM, account.email, account.connection_id, 'provider says']) expect([secret, line.toLowerCase().includes(secret.toLowerCase())]).toEqual([secret, false]);
  });
});
