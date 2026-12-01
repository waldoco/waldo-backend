import { describe, expect, it } from 'vitest';
import { gmailWatchesBook } from '../src/channels/gmail-watches';
import { calendarChannelsBook } from '../src/channels/calendar-watches';
import { describePushFailure, gmailWatchDue, googleErrorDetail, startGmailWatch, watchDue, RETRY_AFTER_FAILURE_MS } from '../src/connectors/google-push';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const kv = () => { const map = new Map<string, unknown>(); return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); }, delete: (key: string) => map.delete(key) }; };

describe('a failed renewal keeps the live channel', () => {
  it('Gmail: pushes are still admitted, the retry waits out the backoff, and the expiry alert names the account', () => {
    const book = gmailWatchesBook(kv());
    const now = 100 * DAY;
    book.record('conn-1', { historyId: '100', expiration: now + 2 * DAY }, now - 6 * DAY);
    book.fail('conn-1', now);
    expect(book.admit('conn-1', '101')).toBe('conn-1');
    expect(gmailWatchDue(book.state('conn-1'), now + HOUR)).toBe(false);
    expect(gmailWatchDue(book.state('conn-1'), now + RETRY_AFTER_FAILURE_MS)).toBe(true);
    // Pushes still arrive, so the owner is not told mail is not pushed; expiring() carries the warning.
    expect(book.misses()).toEqual([]);
    expect(book.expiring(now, DAY)).toEqual([]);
    expect(book.expiring(now + 1.5 * DAY, DAY)).toEqual([{ account: 'conn-1', expiration: now + 2 * DAY, failedAt: now }]);
    book.record('conn-1', { historyId: '120', expiration: now + 9 * DAY }, now + 7 * HOUR);
    expect(book.misses()).toEqual([]);
    expect(book.expiring(now + 8 * DAY, 2 * DAY)).toEqual([]);
  });

  it('Gmail: a failure after expiry, or with no watch, is a plain miss', () => {
    const book = gmailWatchesBook(kv());
    book.record('conn-1', { historyId: '100', expiration: 10 }, 0);
    book.fail('conn-1', 20);
    book.fail('conn-2', 20);
    expect(book.admit('conn-1', '101')).toBeNull();
    expect(book.misses().map(miss => miss.account)).toEqual(['conn-1', 'conn-2']);
  });

  it('Calendar: the channel survives a failed renewal and still admits its pushes', () => {
    const book = calendarChannelsBook(kv());
    const now = 100 * DAY;
    book.record('a', 'primary', { channelId: 'ch-1', resourceId: 'r', expiration: now + 12 * HOUR }, null);
    book.fail('a', 'primary', now);
    expect(book.admit('ch-1', 'exists', 1)).toEqual({ account: 'a', calendarId: 'primary' });
    expect(watchDue(book.state('a', 'primary'), now + HOUR)).toBe(false);
    expect(book.failures()).toEqual([]);
    expect(book.expiring(now, DAY)).toEqual([{ account: 'a', calendarId: 'primary', expiration: now + 12 * HOUR, failedAt: now }]);
    book.clearFailures('a');
    expect(book.failures()).toEqual([]);
    expect(book.live('a', 'primary')?.channelId).toBe('ch-1');
  });
});

describe("Google's error body", () => {
  it('is read into the failure, bounded, without the request', async () => {
    const body = JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'User not authorized to perform this action.', errors: [{ reason: 'forbidden', domain: 'global' }] } });
    const fetcher = (async () => new Response(body, { status: 403 })) as unknown as typeof fetch;
    const failure = await startGmailWatch(fetcher, 'secret-bearer', 'projects/waldo-dev/topics/waldo-gmail-push').catch((error: unknown) => error);
    const described = describePushFailure(failure);
    expect(described).toEqual({ status: 403, code: 'refused', google: { status: 'PERMISSION_DENIED', reasons: ['forbidden'], message: 'User not authorized to perform this action.' } });
    expect(JSON.stringify(described)).not.toContain('secret-bearer');
    expect(googleErrorDetail('<html>')).toBeNull();
    expect(googleErrorDetail(JSON.stringify({ error: 'x' }))).toBeNull();
    expect(describePushFailure(new Error('x'))).toEqual({ status: null, code: 'unknown', google: null });
  });
});
