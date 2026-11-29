import { gmailWatchDue, type GmailPushConfig, type GmailWatch, type GmailWatchState } from '../connectors/google-push';
import type { GmailWatchMiss } from './gmail-push';

// GOOGLE_REALTIME_TRIAGE: one Gmail watch per connected mail account. Pushes are routed by mailbox through the connections
// table, which hands this object the account's connection: a push marks just that mailbox to be read. An account held the
// older way (a raw token here) has no connection row, so it cannot be watched and is read on the poll.
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;
// A live watch whose renewal failed keeps its channel (pushes still arrive until Google's expiration) and records the
// failure beside it, so the next renewal waits out the backoff and the expiry alert can see it.
type Live = Readonly<{ historyId: string; startedAt: number; expiration: number; lastFailedAt?: number; lastReason?: GmailWatchMiss }>;
type Stored = Live | Readonly<{ failedAt: number; reason: GmailWatchMiss }>;
const KEY = 'gmail_watches_v1';

export const gmailWatchesBook = (kv: Kv) => {
  const read = (): Record<string, Stored> => kv.get<Record<string, Stored>>(KEY) ?? {};
  const put = (account: string, stored: Stored | null) => {
    const { [account]: _old, ...rest } = read();
    kv.put(KEY, stored === null ? rest : { ...rest, [account]: stored });
  };
  return {
    accounts: (): readonly string[] => Object.keys(read()),
    state: (account: string): GmailWatchState | null => {
      const stored = read()[account];
      if (!stored) return null;
      if ('failedAt' in stored) return { failedAt: stored.failedAt };
      return stored.lastFailedAt !== undefined ? { failedAt: stored.lastFailedAt } : { startedAt: stored.startedAt, expiration: stored.expiration };
    },
    record: (account: string, watch: GmailWatch, now: number) => put(account, { historyId: watch.historyId, startedAt: now, expiration: watch.expiration }),
    fail: (account: string, now: number, reason: GmailWatchMiss = 'failed') => {
      const stored = read()[account];
      put(account, stored && !('failedAt' in stored) && stored.expiration > now ? { ...stored, lastFailedAt: now, lastReason: reason } : { failedAt: now, reason });
    },
    // Live watches whose renewal failed and that lapse within `within` ms: pushes stop at expiration, so these need an alert.
    expiring: (now: number, within: number): readonly Readonly<{ account: string; expiration: number; failedAt: number }>[] =>
      Object.entries(read()).flatMap(([account, stored]) => !('failedAt' in stored) && stored.lastFailedAt !== undefined && stored.expiration - now < within
        ? [{ account, expiration: stored.expiration, failedAt: stored.lastFailedAt }] : []),
    forget: (account: string) => put(account, null),
    // A reconnect may fix what failed: the mailbox is tried at the next upkeep. A live watch is left alone.
    clearFailure: (account: string) => {
      const stored = read()[account];
      if (stored && 'failedAt' in stored) put(account, null);
      else if (stored?.lastFailedAt !== undefined) { const { lastFailedAt: _at, lastReason: _reason, ...live } = stored; put(account, live); }
    },
    misses: (): readonly Readonly<{ account: string; at: number; reason: GmailWatchMiss }>[] =>
      Object.entries(read()).flatMap(([account, stored]) => 'failedAt' in stored ? [{ account, at: stored.failedAt, reason: stored.reason }]
        : stored.lastFailedAt !== undefined ? [{ account, at: stored.lastFailedAt, reason: stored.lastReason ?? 'failed' }] : []),
    // The account a push is for. History ids only grow per mailbox: an equal or older one is a redelivery or out of order.
    admit: (connection: string, historyId: string): string | null => {
      const stored = read()[connection];
      if (!stored || 'failedAt' in stored || !/^\d{1,30}$/.test(historyId) || BigInt(historyId) <= BigInt(stored.historyId)) return null;
      put(connection, { ...stored, historyId });
      return connection;
    },
  };
};
export type GmailWatchesBook = ReturnType<typeof gmailWatchesBook>;

export type GmailWatchesOutcome = Readonly<{ started: number; failed: number; skipped: number; fresh: number }> | 'skipped';

export const ensureGmailWatches = async (deps: Readonly<{
  book: GmailWatchesBook; now: number; config: GmailPushConfig | null; doName: string | undefined;
  proxy: Readonly<{ gmailWatch(doName: string, connection: string, topic: string): Promise<GmailWatch> }> | null;
  // The mail-scoped accounts read, in connect order.
  accounts: readonly Readonly<{ id: string; local: boolean }>[];
  // Told why a start or renewal failed (Google's error status and reason, never the token).
  log?: (account: string, error: unknown) => void;
}>): Promise<GmailWatchesOutcome> => {
  const { book, now } = deps;
  if (!deps.config || !deps.doName || !deps.proxy) return 'skipped';
  let started = 0, failed = 0, skipped = 0, fresh = 0;
  for (const account of deps.accounts) {
    if (!gmailWatchDue(book.state(account.id), now)) { fresh += 1; continue; }
    if (account.local) { book.fail(account.id, now, 'local_rail'); skipped += 1; continue; }
    try {
      book.record(account.id, await deps.proxy.gmailWatch(deps.doName, account.id, deps.config.topic), now);
      started += 1;
    } catch (error) {
      deps.log?.(account.id, error);
      book.fail(account.id, now);
      failed += 1;
    }
  }
  // A mailbox no longer read is forgotten, so its pushes wake nothing; Gmail lets its watch lapse within seven days.
  for (const account of book.accounts().filter(id => !deps.accounts.some(known => known.id === id))) book.forget(account);
  return { started, failed, skipped, fresh };
};
