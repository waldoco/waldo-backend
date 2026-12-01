import { describe, expect, it } from 'vitest';
import { calendarPushBook } from '../src/channels/calendar-push';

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
