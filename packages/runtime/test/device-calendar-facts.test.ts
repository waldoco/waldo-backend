import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { DeviceCalendarSnapshotV1 } from '../../contracts/src/app/device-context';
import { deviceCalendarBook, phoneEventRef } from '../src/channels/device-calendar';
import { inboxStore } from '../src/inbox/store';

// Synthetic phone calendars: made-up names, ids and times.
const NOW = Date.parse('2026-11-09T06:00:00Z');
const DEVICE = '0c9d6a7e-1f2b-4c3d-8e9f-0a1b2c3d4e5f';
const meeting = { device_event_id: '1042', calendar_id: '7', start: '2026-11-09T09:00:00Z', end: '2026-11-09T10:00:00Z', all_day: false, title: 'Ops review', location: 'Room 4', availability: 'busy' } as const;
const lunch = { device_event_id: '1043', calendar_id: '7', start: '2026-11-09T12:00:00Z', end: '2026-11-09T13:00:00Z', all_day: false, title: 'Lunch with team', availability: 'busy' } as const;
let seq = 0;
const snap = (over: Partial<DeviceCalendarSnapshotV1> = {}): DeviceCalendarSnapshotV1 => ({
  request_id: `dcal-${(seq += 1).toString().padStart(6, '0')}`, expected_epoch: 1, device_id: DEVICE, platform: 'android', timezone: 'Asia/Kolkata',
  observed_at: new Date(NOW).toISOString(), window: { from: new Date(NOW - 86_400_000).toISOString(), to: new Date(NOW + 14 * 86_400_000).toISOString() },
  times_only: false, complete: true, calendars: [{ calendar_id: '7', name: 'Work', account_type: 'exchange' }], events: [meeting, lunch], ...over,
});

describe('a phone calendar change is a per-event fact', () => {
  it('writes created, moved (with the old times), updated and cancelled facts; the first snapshot is a baseline and a replay writes nothing', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`device-calendar-facts-${seq += 1}`)), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql, () => NOW);
      const book = deviceCalendarBook(state.storage.sql, () => NOW, inbox);
      book.grant({ request_id: 'dcal-grant-0001', purposes: [{ purpose: 'storage_compute', expected_epoch: 0 }, { purpose: 'model_processing', expected_epoch: 0 }] }, 'grant-digest');
      expect(book.ingest(snap(), 'd1')).toMatchObject({ status: 'accepted' });
      expect(inbox.latest()).toBe(0);
      const changed = snap({ events: [{ ...meeting, start: '2026-11-09T11:00:00Z', end: '2026-11-09T12:00:00Z' }, { ...lunch, title: 'Lunch with Dana' },
        { device_event_id: '1044', calendar_id: '7', start: '2026-11-09T15:00:00Z', end: '2026-11-09T16:00:00Z', all_day: false, title: 'Design sync', availability: 'busy' }] });
      expect(book.ingest(changed, 'd2')).toMatchObject({ status: 'accepted' });
      const facts = () => inbox.listSince(0, 50).facts.map(fact => fact.body?.kind === 'calendar' ? fact.body : null);
      expect(facts()).toEqual([
        expect.objectContaining({ account: 'phone', calendar_id: '7', event_id: phoneEventRef(DEVICE, '1042'), change: 'moved', starts_at: '2026-11-09T11:00:00Z', previous_starts_at: '2026-11-09T09:00:00Z' }),
        expect.objectContaining({ event_id: phoneEventRef(DEVICE, '1043'), change: 'updated', title: 'Lunch with Dana' }),
        expect.objectContaining({ event_id: phoneEventRef(DEVICE, '1044'), change: 'created', title: 'Design sync' }),
      ]);
      expect(JSON.stringify(facts())).not.toContain('"1042"');
      // The same request replays from its receipt; the same content in a new request writes no new fact.
      expect(book.ingest(changed, 'd2')).toMatchObject({ replayed: true });
      expect(book.ingest({ ...changed, request_id: 'dcal-replay-000001' }, 'd3')).toMatchObject({ status: 'accepted' });
      expect(inbox.latest()).toBe(3);
      // An event gone from a complete snapshot is cancelled, with the times it had.
      expect(book.ingest(snap({ events: [{ ...meeting, start: '2026-11-09T11:00:00Z', end: '2026-11-09T12:00:00Z' }, { ...lunch, title: 'Lunch with Dana' }] }), 'd4')).toMatchObject({ status: 'accepted' });
      expect(facts().at(-1)).toMatchObject({ event_id: phoneEventRef(DEVICE, '1044'), change: 'cancelled', previous_starts_at: '2026-11-09T15:00:00Z' });
      // Switching the phone to times only (no titles, no places) is the sharing mode, not a change to every event.
      const kept = inbox.latest();
      const timesOnly = (events: DeviceCalendarSnapshotV1['events']) => events.map(({ title: _t, location: _l, ...rest }) => rest);
      expect(book.ingest(snap({ times_only: true, events: timesOnly([{ ...meeting, start: '2026-11-09T11:00:00Z', end: '2026-11-09T12:00:00Z' }]) }), 'd4b')).toMatchObject({ status: 'accepted' });
      expect(inbox.latest()).toBe(kept + 1);
      expect(facts().at(-1)).toMatchObject({ event_id: phoneEventRef(DEVICE, '1043'), change: 'cancelled' });
      // A calendar the owner stopped sharing is not a cancellation.
      const before = inbox.latest();
      expect(book.ingest(snap({ calendars: [], events: [] }), 'd5')).toMatchObject({ status: 'accepted' });
      expect(inbox.latest()).toBe(before);
    });
  });

  it('without an inbox (the old path), a snapshot writes no fact', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`device-calendar-facts-${seq += 1}`)), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql, () => NOW);
      const book = deviceCalendarBook(state.storage.sql, () => NOW);
      book.grant({ request_id: 'dcal-grant-0001', purposes: [{ purpose: 'storage_compute', expected_epoch: 0 }, { purpose: 'model_processing', expected_epoch: 0 }] }, 'grant-digest');
      book.ingest(snap(), 'd1');
      book.ingest(snap({ events: [meeting] }), 'd2');
      expect(inbox.latest()).toBe(0);
    });
  });
});
