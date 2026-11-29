import { describe, expect, it, vi } from 'vitest';
import { calendarPushBook, wakeBriefSweep } from '../src/channels/calendar-push';
import { BRIEF_SWEEP_ID } from '../src/channels/event-briefs';
import type { ScheduleEntry } from '@waldo/contracts';

const kv = () => { const map = new Map<string, unknown>(); return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); }, delete: (key: string) => map.delete(key), map }; };
const HOUR = 3_600_000;

describe('the older primary channel is handed over once', () => {
  it('a live channel comes back with its connection and leaves the book empty; a failure or nothing hands over nothing', () => {
    const store = kv();
    store.put('calendar_push', { channelId: 'chan-1', resourceId: 'res-1', expiration: 100 * HOUR, connection: 'conn', highest: 4 });
    expect(calendarPushBook(store).handOver()).toEqual({ channelId: 'chan-1', resourceId: 'res-1', expiration: 100 * HOUR, connection: 'conn' });
    expect(store.map.has('calendar_push')).toBe(false);
    expect(calendarPushBook(store).handOver()).toBeNull();
    store.put('calendar_push', { failedAt: 5, reason: 'failed' });
    expect(calendarPushBook(store).handOver()).toBeNull();
    expect(store.map.has('calendar_push')).toBe(true);
  });
});

describe('the wake pulls the existing update sweep forward', () => {
  const entry = (over: Partial<ScheduleEntry> = {}): ScheduleEntry => ({ id: BRIEF_SWEEP_ID, kind: 'pre_activity_spot', occurrence_at: 10 * 60_000, due_at: 10 * 60_000, recurrence: { type: 'interval', every_ms: 600_000, phase_ms: 0 }, payload_refs: { id: BRIEF_SWEEP_ID }, status: 'armed', attempts: 0, last_fired_at: null, quarantined_until: null, created_at: 0, updated_at: 0, ...over } as ScheduleEntry);
  const scheduler = (found: ScheduleEntry | null) => ({ lookup: vi.fn(() => found ? { state: 'entry' as const, entry: found } : { state: 'absent' as const }), pullForward: vi.fn(async () => true) });
  it('asks the scheduler to move only the next run, to now', async () => {
    const s = scheduler(entry());
    expect(await wakeBriefSweep(s, 1000)).toBe(true);
    expect(s.pullForward).toHaveBeenCalledWith(BRIEF_SWEEP_ID, 1000);
  });
  it('asks for no sooner than a minute after the last run', async () => {
    const recent = scheduler(entry({ last_fired_at: 900 }));
    await wakeBriefSweep(recent, 1000);
    expect(recent.pullForward).toHaveBeenCalledWith(BRIEF_SWEEP_ID, 60_900);
  });
  it('does nothing when the owner has no sweep (opted out, or a zone not confirmed) or it is quarantined', async () => {
    const absent = scheduler(null);
    expect(await wakeBriefSweep(absent, 1000)).toBe(false);
    const held = scheduler(entry({ status: 'quarantined' }));
    expect(await wakeBriefSweep(held, 1000)).toBe(false);
    expect(held.pullForward).not.toHaveBeenCalled();
  });
});
