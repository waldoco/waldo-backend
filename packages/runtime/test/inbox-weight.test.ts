import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { weightPort } from '../src/inbox/weight';

const NOW = Date.parse('2026-11-30T03:30:00Z'); // 09:00 in Asia/Kolkata
const event = (account: string, id: string, start: string, end: string, extra: Record<string, unknown> = {}, etag = '1') => ({
  dedupe_key: `calendar:${account}:primary:${id}:${etag}`, occurred_at: Date.parse(start),
  body: { kind: 'calendar' as const, account, calendar_id: 'primary', event_id: id, change: 'updated' as const, title: `Event ${id}`, starts_at: start, ends_at: end, ...extra },
});

describe('Weight by the hour', () => {
  it('a busy day: minutes per local hour, a back-to-back run, travel and training only by stated category, cancellations dropped', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('weight-busy')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(event('a@example.com', 'e1', '2026-11-30T09:00:00+05:30', '2026-11-30T10:00:00+05:30'));
      inbox.append(event('a@example.com', 'e2', '2026-11-30T10:05:00+05:30', '2026-11-30T10:35:00+05:30'));
      inbox.append(event('a@example.com', 'e3', '2026-11-30T14:00:00+05:30', '2026-11-30T15:00:00+05:30', { category: 'training' }));
      inbox.append(event('a@example.com', 'e4', '2026-11-30T17:00:00+05:30', '2026-11-30T18:00:00+05:30', { title: 'Run club' }));
      inbox.append(event('a@example.com', 'e4', '2026-11-30T17:00:00+05:30', '2026-11-30T18:00:00+05:30', { change: 'cancelled' }, '2'));
      inbox.append(event('a@example.com', 'e5', '2026-11-30', '2026-12-01'));
      const [today] = weightPort(inbox).week(NOW, 'Asia/Kolkata');
      const hour = (h: number) => today!.hours[h]!;
      expect(today!.day).toBe('2026-11-30');
      expect([hour(9), hour(10)]).toEqual([
        { hour: 9, planned_minutes: 60, back_to_back: true, travel_minutes: 0, training_minutes: 0 },
        { hour: 10, planned_minutes: 30, back_to_back: true, travel_minutes: 0, training_minutes: 0 }]);
      expect(hour(14)).toMatchObject({ planned_minutes: 60, back_to_back: false, training_minutes: 60 });
      expect(hour(17).planned_minutes).toBe(0);
      expect(today!.planned_minutes).toBe(150);
      expect(weightPort(inbox).busyToday(NOW, 'Asia/Kolkata').map(s => (s.end - s.start) / 60_000)).toEqual([60, 30, 60]);
    });
  });

  it('an empty day is all zeros, never null, and the week runs eight days', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('weight-empty')), async (_i, state) => {
      const week = weightPort(inboxStore(state.storage.sql)).week(NOW, 'UTC');
      expect(week).toHaveLength(8);
      expect(week[0]!.hours).toHaveLength(24);
      expect(week.every(day => day.planned_minutes === 0 && day.accounts === 0 && day.hours.every(h => !h.back_to_back))).toBe(true);
    });
  });

  it('several accounts: overlapping events count once, and the day says how many accounts it drew on', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('weight-accounts')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(event('work@example.com', 'w1', '2026-11-30T11:00:00Z', '2026-11-30T12:00:00Z'));
      inbox.append(event('home@example.com', 'h1', '2026-11-30T11:30:00Z', '2026-11-30T12:30:00Z'));
      inbox.append(event('home@example.com', 'h2', '2026-12-02T08:00:00Z', '2026-12-02T09:00:00Z', { category: 'travel' }));
      const week = weightPort(inbox).week(NOW, 'UTC');
      expect([week[0]!.hours[11]!.planned_minutes, week[0]!.hours[12]!.planned_minutes, week[0]!.planned_minutes, week[0]!.accounts]).toEqual([60, 30, 90, 2]);
      expect(week[2]).toMatchObject({ day: '2026-12-02', accounts: 1 });
      expect(week[2]!.hours[8]).toMatchObject({ planned_minutes: 60, travel_minutes: 60 });
    });
  });
});
