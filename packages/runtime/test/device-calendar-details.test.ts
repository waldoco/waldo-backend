import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { DeviceCalendarEventV1, DeviceCalendarSnapshotV1 } from '../../contracts/src/app/device-context';
import { deviceCalendarBook } from '../src/channels/device-calendar';
import { inboxStore, type InboxPort } from '../src/inbox/store';
import { queryPhoneCalendarHandler } from '../src/tools/live/phone-calendar';
import { queryPhoneCalendarResultSchema } from '../../contracts/src/tools/schemas/reads';

// A phone event's details (device_calendar revision 2) are kept only under a grant on calendar copy 2, whose words name them.
// Synthetic names, addresses, links and times only.
const NOW = Date.parse('2026-11-09T06:00:00Z');
const DEVICE = '0c9d6a7e-1f2b-4c3d-8e9f-0a1b2c3d4e5f';
const details: Pick<DeviceCalendarEventV1, 'attendees' | 'organizer' | 'notes' | 'meeting_url' | 'my_status' | 'recurrence'> = {
  attendees: [{ name: 'Asha Example', email: 'asha@example.test', role: 'required', status: 'accepted' }, { email: 'owner@example.test', role: 'required', status: 'tentative', self: true }],
  organizer: { name: 'Asha Example', email: 'asha@example.test' },
  notes: 'Agenda:\n1. Plan review\nDial-in code 000000',
  meeting_url: 'https://meet.example.test/abc-defg-hij',
  my_status: 'tentative',
  recurrence: 'FREQ=WEEKLY;BYDAY=MO',
};
const meeting: DeviceCalendarEventV1 = { device_event_id: '1042', calendar_id: '7', start: '2026-11-09T09:00:00Z', end: '2026-11-09T10:00:00Z', all_day: false, title: 'Ops review', availability: 'busy', ...details };
const lunch: DeviceCalendarEventV1 = { device_event_id: '1043', calendar_id: '7', start: '2026-11-09T12:00:00Z', end: '2026-11-09T13:00:00Z', all_day: false, title: 'Lunch', availability: 'busy' };
let seq = 0;
const snap = (over: Partial<DeviceCalendarSnapshotV1> = {}): DeviceCalendarSnapshotV1 => ({
  request_id: `dcal-detail-${(seq += 1).toString().padStart(6, '0')}`, expected_epoch: 1, device_id: DEVICE, platform: 'ios', timezone: 'UTC',
  observed_at: new Date(NOW).toISOString(), window: { from: new Date(NOW - 86_400_000).toISOString(), to: new Date(NOW + 14 * 86_400_000).toISOString() },
  times_only: false, complete: true, calendars: [{ calendar_id: '7', name: 'Work', account_type: 'exchange' }], events: [meeting, lunch], ...over,
} as DeviceCalendarSnapshotV1);
const withBook = (work: (book: ReturnType<typeof deviceCalendarBook>, facts: () => readonly Record<string, unknown>[], sql: SqlStorage) => void | Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`device-calendar-details-${seq += 1}`)), async (_instance, state) => {
    const inbox: InboxPort = inboxStore(state.storage.sql, () => NOW);
    const facts = () => inbox.listSince(0, 200).facts.flatMap(fact => fact.body?.kind === 'calendar' ? [fact.body as Record<string, unknown>] : []);
    await work(deviceCalendarBook(state.storage.sql, () => NOW, inbox), facts, state.storage.sql);
  });
const grant = (book: ReturnType<typeof deviceCalendarBook>, version: 1 | 2, epoch = 0, id = `dcal-grant-v${version}-${epoch}`) =>
  book.grant({ request_id: id, version, purposes: [{ purpose: 'storage_compute', expected_epoch: epoch }, { purpose: 'model_processing', expected_epoch: epoch }] }, `grant-${id}`);
const read = (book: ReturnType<typeof deviceCalendarBook>) => book.read(NOW, NOW + 86_400_000)!.events;

describe('phone calendar details', () => {
  it('golden: under a copy 2 grant an event keeps its details, and the model\'s read carries them', () => withBook(async (book) => {
    expect(grant(book, 2)).toMatchObject({ consents: [{ version: 2 }, { version: 2 }] });
    expect(book.ingest(snap(), 'a')).toMatchObject({ status: 'accepted' });
    const [first, second] = read(book);
    expect(first).toMatchObject({ title: 'Ops review', ...details });
    expect(second).not.toHaveProperty('attendees');
    expect(second).not.toHaveProperty('notes');
    const tool = queryPhoneCalendarHandler({ read: (from, to) => book.read(from, to), googleUids: async () => null }, { timezone: 'UTC', now: () => new Date(NOW) });
    const result = queryPhoneCalendarResultSchema.parse((await tool.handle({}, undefined as never) as { data: unknown }).data);
    expect(result.state === 'available' && result.events[0]).toMatchObject({ title: 'Ops review', ...details });
  }));

  it('under a copy 1 grant the details are stripped and the event kept', () => withBook((book, _facts, sql) => {
    grant(book, 1);
    expect(book.ingest(snap(), 'a')).toMatchObject({ status: 'accepted' });
    const [first] = read(book);
    expect(first).toMatchObject({ title: 'Ops review', start: meeting.start });
    for (const field of Object.keys(details)) expect(first).not.toHaveProperty(field);
    // Nothing of them is stored either.
    expect(sql.exec<{ details: string | null }>("SELECT details FROM device_calendar_events WHERE device_event_id = '1042'").one().details).toBeNull();
  }));

  it('a copy 1 grant sent again on copy 2 at its current epoch moves to copy 2, and a replay of the old grant changes nothing', () => withBook((book) => {
    grant(book, 1);
    expect(book.consents().map(row => row.version)).toEqual([1, 1]);
    expect(grant(book, 2, 1)).toMatchObject({ consents: [{ version: 2, status: 'granted', epoch: 1 }, { version: 2, status: 'granted', epoch: 1 }], replayed: false });
    expect(grant(book, 1)).toMatchObject({ replayed: true });
    expect(book.consents().map(row => row.version)).toEqual([2, 2]);
    book.ingest(snap(), 'a');
    expect(read(book)[0]).toMatchObject(details);
  }));

  it('withdrawing deletes the details with everything else, and a grant after it starts again on the copy it names', () => withBook((book, _facts, sql) => {
    grant(book, 2);
    book.ingest(snap(), 'a');
    book.withdraw({ request_id: 'dcal-withdraw-01', purpose: 'model_processing', expected_epoch: 1 }, 'w');
    expect(sql.exec('SELECT 1 FROM device_calendar_events').toArray()).toEqual([]);
    grant(book, 1, 2);
    expect(book.consents().map(row => row.version)).toEqual([1, 1]);
  }));

  it('a change to an event\'s details is a calendar fact that carries none of them', () => withBook((book, facts) => {
    grant(book, 2);
    book.ingest(snap(), 'a');
    expect(facts()).toEqual([]);
    book.ingest(snap({ observed_at: new Date(NOW + 1).toISOString(), events: [{ ...meeting, my_status: 'declined', notes: 'Moved agenda' }, lunch] }), 'b');
    expect(facts()).toHaveLength(1);
    expect(facts()[0]).toMatchObject({ change: 'updated', title: 'Ops review' });
    const words = JSON.stringify(facts()[0]);
    for (const secret of ['declined', 'Moved agenda', 'asha@example.test', 'meet.example.test', 'FREQ=']) expect(words).not.toContain(secret);
    // A snapshot without details (a build that does not send them) is the sharing mode, not a change.
    const { attendees: _a, organizer: _o, notes: _n, meeting_url: _m, my_status: _s, recurrence: _r, ...bare } = meeting;
    book.ingest(snap({ observed_at: new Date(NOW + 2).toISOString(), events: [bare, lunch] }), 'c');
    expect(facts()).toHaveLength(1);
  }));

  it('an event missing beside ones the phone dropped is not read as cancelled', () => withBook((book, facts) => {
    grant(book, 2);
    book.ingest(snap(), 'a');
    book.ingest(snap({ observed_at: new Date(NOW + 1).toISOString(), dropped: 1, events: [meeting] }), 'b');
    expect(facts()).toEqual([]);
    expect(read(book).map(event => event.title)).toEqual(['Ops review', 'Lunch']);
    book.ingest(snap({ observed_at: new Date(NOW + 2).toISOString(), events: [meeting] }), 'c');
    expect(facts()).toMatchObject([{ change: 'cancelled', title: 'Lunch' }]);
  }));
});
