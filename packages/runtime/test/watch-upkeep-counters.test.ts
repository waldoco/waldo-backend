import { describe, expect, it } from 'vitest';
import { GOOGLE_FEATURE_SCOPES } from '../src/connectors/google';
import { watchUpkeep, type WatchUpkeepDeps } from '../src/channels/watch-upkeep';

describe('watch upkeep counters', () => {
  it('counts a failed renewal and each watch about to lapse, by source only', async () => {
    const counted: string[] = [];
    const gmailBook = { expiring: () => [{ account: 'a', expiration: 1, failedAt: 0 }, { account: 'b', expiration: 1, failedAt: 0 }] };
    await watchUpkeep({
      accounts: async () => [{ scopes: [...GOOGLE_FEATURE_SCOPES.mail, ...GOOGLE_FEATURE_SCOPES.calendar, 'https://www.googleapis.com/auth/calendar'] }], cancel: async () => undefined,
      calendars: { get book(): never { throw new Error('calendar book unreadable'); } },
      gmails: { accounts: [], book: gmailBook, config: null, doName: 'o1', proxy: null },
      log: () => undefined, count: (event: string, source: string, value = 1) => { counted.push(`${event}:${source}:${value}`); },
    } as unknown as WatchUpkeepDeps);
    expect(counted).toEqual(['watch_renew_failed:gcal:1', 'watch_expiring:gmail:2', 'watch_renew_failed:gmail:1']);
  });
});
