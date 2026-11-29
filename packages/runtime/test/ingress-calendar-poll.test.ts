import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { calendarChannelsBook } from '../src/channels/calendar-watches';
import { calendarSafetyPoll, CALENDAR_POLL_EVERY_MS, type WatchedCalendar } from '../src/ingress/calendar-poll';
import { applyIngress, type IngressDeps } from '../src/ingress/convert';
import { ingressMessageSchema, type IngressMessage } from '../src/ingress/queue';
import { inboxStore } from '../src/inbox/store';

const NOW = 10 * CALENDAR_POLL_EVERY_MS;
const LIVE = { channelId: 'ch-1', resourceId: 'r-1', expiration: NOW + 86_400_000 };
const calendars: readonly WatchedCalendar[] = [
  { account: 'a@example.com', calendarId: 'primary', state: LIVE },
  { account: 'a@example.com', calendarId: 'team', state: { failedAt: NOW - 3_600_000 } },
  { account: 'b@example.com', calendarId: 'primary', state: { ...LIVE, channelId: 'ch-2', expiration: NOW - 1 } },
  { account: 'b@example.com', calendarId: 'never', state: null },
];
const run = async (over: Partial<Parameters<typeof calendarSafetyPoll>[0]> = {}) => {
  const sent: IngressMessage[] = [], marks: number[] = [];
  const count = await calendarSafetyPoll({ doName: 'o1', calendars, lastPolledAt: null, now: NOW, append: async m => { sent.push(...m); }, markPolled: at => { marks.push(at); }, ...over });
  return { count, sent, marks };
};

describe('calendar safety poll', () => {
  it('hands only the calendars whose watch failed, lapsed or never started to the calendar converter, once per window', async () => {
    const first = await run();
    expect(first.count).toBe(3);
    expect(first.sent.every(message => ingressMessageSchema.safeParse(message).success)).toBe(true);
    expect(first.sent.map(message => message.payload)).toEqual([{ poll: true, account: 'a@example.com', calendar_id: 'team' }, { poll: true, account: 'b@example.com', calendar_id: 'primary' }, { poll: true, account: 'b@example.com', calendar_id: 'never' }]);
    expect(first.marks).toEqual([NOW]);
    expect((await run({ lastPolledAt: NOW - 60_000 })).sent).toEqual([]);
    expect((await run({ lastPolledAt: NOW - CALENDAR_POLL_EVERY_MS })).sent.map(m => m.dedupe_key)).toEqual(first.sent.map(m => m.dedupe_key));
  });

  it('an owner whose watches all work marks the window and sends nothing', async () => {
    const healthy = await run({ calendars: [calendars[0]!] });
    expect([healthy.count, healthy.sent, healthy.marks.length]).toEqual([0, [], 1]);
  });

  it('a poll message becomes calendar change facts only for a calendar the owner object still polls', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('ingress-calendar-poll')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql), kv = state.storage.kv;
      const book = calendarChannelsBook(kv);
      book.fail('a@example.com', 'team', NOW - 3_600_000);
      book.record('a@example.com', 'primary', LIVE, null);
      const tokens = new Map<string, string>([['a@example.com|team', 's1'], ['a@example.com|primary', 's1']]);
      const reads: string[] = [];
      const google = { mailFactsPage: async () => { throw new Error('no mail here'); },
        calendarDelta: async (calendarId: string) => { reads.push(calendarId); return { state: 'delta' as const, sync_token: 's2', events: [{ id: 'e1', etag: '"1"', status: 'confirmed', title: 'Physio', start: '2026-11-30T10:00:00Z', end: '2026-11-30T11:00:00Z', all_day: false, created: '' }] }; } };
      const { sent } = await run({ calendars: [{ account: 'a@example.com', calendarId: 'team', state: book.state('a@example.com', 'team') }] });
      const forged: IngressMessage = { ...sent[0]!, dedupe_key: 'forged', payload: { poll: true, account: 'a@example.com', calendar_id: 'primary' } };
      const deps = {
        inbox, google: async () => google as unknown as Awaited<ReturnType<IngressDeps['google']>>, mailBaseline: async () => '1', calendarFrom: () => 0,
        mailCursors: { get: () => null, set: () => undefined },
        calendarTokens: { get: (a: string, c: string) => tokens.get(`${a}|${c}`) ?? null, set: (a: string, c: string, t: string) => { tokens.set(`${a}|${c}`, t); } },
        calendarChannel: () => null,
        calendarPolled: (account: string, calendarId: string) => { const watch = book.state(account, calendarId); return watch !== null && 'failedAt' in watch; },
        admitWhatsApp: async () => undefined, admitIMessageTurn: async () => undefined, admitAgentMail: async () => undefined, healthSamples: async () => undefined,
      } satisfies IngressDeps;
      expect(await applyIngress([...sent, forged], deps)).toEqual({ facts: 1, handed: 0, skipped: 1 });
      expect(reads).toEqual(['team']);
      expect(inbox.listSince(0, 10).facts.map(fact => fact.body)).toEqual([expect.objectContaining({ kind: 'calendar', account: 'a@example.com', calendar_id: 'team', event_id: 'e1' })]);
      // Without the owner object's check, a poll message is never read.
      const { calendarPolled: _drop, ...unchecked } = deps;
      expect(await applyIngress(sent, unchecked)).toEqual({ facts: 0, handed: 0, skipped: 1 });
    });
  });
});
