import { googleHas } from '../connectors/google';
import { describePushFailure, RETRY_AFTER_FAILURE_MS } from '../connectors/google-push';
import type { Scheduler } from '../scheduler/multiplexer';
import { ensureCalendarWatches } from './calendar-watches';
import { ensureGmailWatches, type GmailWatchMiss } from './gmail-watches';
import { localIso } from './reminders';

// Keeps a Gmail watch per connected mail account and a Calendar channel per read calendar started and renewed. This is
// infrastructure: it sends the owner nothing, so it runs whatever their schedule preferences and time-zone state are; a
// push it enables reaches the loop as an inbox fact.
export const WATCH_UPKEEP_ID = 'google-watch-upkeep';
// How often the books are asked. They decide when a watch is due: a day before it lapses, or six hours after a miss.
export const WATCH_UPKEEP_EVERY_MS = 60 * 60_000;

type Scoped = Readonly<{ scopes: readonly string[] | null }>;
export type WatchGrants = Readonly<{ mail: boolean; calendar: boolean }>;
export const watchGrants = (accounts: readonly Scoped[]): WatchGrants => ({
  mail: accounts.some(account => googleHas(account.scopes, 'mail')),
  calendar: accounts.some(account => googleHas(account.scopes, 'calendar')),
});

// Upkeep exists while a mail or calendar grant does. A first arm runs it at once, so an account connected before upkeep
// existed is watched on the owner object's next wake. `restart` runs it at once for a grant that just changed, even while
// it waits out a retry or a pause. Arming never cancels, so a start-up racing a connect cannot undo it. A row this Worker
// cannot read is left as it is.
export const armWatchUpkeep = async (scheduler: Scheduler, grants: WatchGrants, now: number, restart = false): Promise<void> => {
  if (!grants.mail && !grants.calendar) return;
  const found = scheduler.lookup(WATCH_UPKEEP_ID);
  if (found.state === 'unreadable' || (found.state === 'entry' && !restart)) return;
  await scheduler.schedule({
    id: WATCH_UPKEEP_ID, kind: 'watch_upkeep', payloadRefs: { id: WATCH_UPKEEP_ID }, occurrenceAt: now, dueAt: now,
    recurrence: { type: 'interval', every_ms: WATCH_UPKEEP_EVERY_MS, phase_ms: 0 },
  });
};

// Ends upkeep once no mail or calendar grant is left.
export const endWatchUpkeep = async (scheduler: Scheduler, grants: WatchGrants): Promise<void> => {
  if (!grants.mail && !grants.calendar) await scheduler.cancelReadable(WATCH_UPKEEP_ID);
};

type WatchHop = 'calendar_watch' | 'gmail_watch';
export type WatchUpkeepDeps = Readonly<{
  // Bounded counters (observability/counters.ts): a failed start or renewal, and a live watch about to lapse.
  count?(event: 'watch_renew_failed' | 'watch_expiring', source: 'gmail' | 'gcal', value?: number): void;
  accounts(): Promise<readonly Scoped[]>;
  cancel(): Promise<void>;
  // Every calendar the owner reads on each account gets its own channel, and each mail account its own watch.
  calendars: Omit<Parameters<typeof ensureCalendarWatches>[0], 'now'>;
  gmails: Omit<Parameters<typeof ensureGmailWatches>[0], 'now'>;
  log(line: Readonly<{ hop: WatchHop; ok: boolean; code: string; ms: number }>): void;
}>;

// Each watch runs on its own. One that throws counts as a failed start, so it waits out the same backoff (a stored state
// it could not read is replaced by that failure) and never keeps the other from running. Only a failure that could not
// be recorded is thrown, after both have run, so the scheduler retries it. A watch without its grant is not tried, and
// with no grant left upkeep ends itself, silently.
// A live watch that failed to renew and lapses within a day is logged as expiring on every upkeep until it renews: after
// expiration Google sends no more pushes and mail is read only by the sweep.
const EXPIRY_ALERT_MS = 24 * 3_600_000;
// Google's status and reasons, bounded, with no account, token or address.
const failureCode = (hop: string, error: unknown): string => {
  const { status, code, google } = describePushFailure(error);
  return `${hop}_refused:http=${status ?? 'none'}:code=${code}:google=${google?.status ?? 'none'}:${google?.reasons.join(',') || 'none'}`.slice(0, 240);
};
export const watchUpkeep = async (deps: WatchUpkeepDeps): Promise<void> => {
  const grants = watchGrants(await deps.accounts());
  if (!grants.mail && !grants.calendar) return deps.cancel();
  let unrecorded: unknown;
  const step = async (hop: WatchHop, granted: boolean, book: Readonly<{ fail(now: number): void }>, ensure: (now: number) => Promise<Readonly<{ ok: boolean; code: string }> | null>) => {
    if (!granted) return;
    const now = Date.now();
    let outcome: Readonly<{ ok: boolean; code: string }> | null;
    try { outcome = await ensure(now); } catch {
      outcome = { ok: false, code: `${hop}_failed` };
      try { book.fail(now); } catch (error) { unrecorded ??= error; }
    }
    if (outcome) deps.log({ hop, ...outcome, ms: Date.now() - now });
    if (outcome && !outcome.ok) deps.count?.('watch_renew_failed', hop === 'gmail_watch' ? 'gmail' : 'gcal');
  };
  const calendars = deps.calendars;
  // Each calendar keeps its own backoff, so a throw here (the grant lookup) is simply tried again at the next upkeep.
  await step('calendar_watch', grants.calendar, { fail: () => undefined }, async now => {
    const watch = await ensureCalendarWatches({ ...calendars, now, log: calendars.log ?? ((_account, error) => deps.log({ hop: 'calendar_watch', ok: false, code: failureCode('calendar_watch', error), ms: 0 })) });
    const expiring = calendars.book.expiring(now, EXPIRY_ALERT_MS);
    if (expiring.length) { deps.log({ hop: 'calendar_watch', ok: false, code: `calendar_watch_expiring:channels=${expiring.length}`, ms: 0 }); deps.count?.('watch_expiring', 'gcal', expiring.length); }
    return watch === 'skipped' || (!watch.started && !watch.failed && !watch.unsupported && !watch.stopped) ? null
      : { ok: watch.failed === 0, code: `calendar_watches:accounts=${calendars.accounts.length}:started=${watch.started}:failed=${watch.failed}:unsupported=${watch.unsupported}:stopped=${watch.stopped}` };
  });
  const gmails = deps.gmails;
  await step('gmail_watch', grants.mail, { fail: () => undefined }, async now => {
    const watch = await ensureGmailWatches({ ...gmails, now, log: gmails.log ?? ((_account, error) => deps.log({ hop: 'gmail_watch', ok: false, code: failureCode('gmail_watch', error), ms: 0 })) });
    const expiring = gmails.book.expiring(now, EXPIRY_ALERT_MS);
    if (expiring.length) { deps.log({ hop: 'gmail_watch', ok: false, code: `gmail_watch_expiring:accounts=${expiring.length}`, ms: 0 }); deps.count?.('watch_expiring', 'gmail', expiring.length); }
    return watch === 'skipped' ? { ok: false, code: 'gmail_watch_skipped:unconfigured' } : !watch.started && !watch.failed && !watch.skipped ? null
      : { ok: watch.failed === 0, code: `gmail_watches:accounts=${gmails.accounts.length}:started=${watch.started}:failed=${watch.failed}:skipped=${watch.skipped}` };
  });
  if (unrecorded !== undefined) throw unrecorded;
};

// A host fact for the owner's turn, built from the books and the connected accounts alone: which account's push is not
// running and what fixes it. Each account is watched on its own, so each one not watched is named. A Calendar start this
// server could not route says nothing, since nothing the owner does would fix it.
type AccountMiss = Readonly<{ account: string; at: number }>;
export const watchStatusLine = (input: Readonly<{
  accounts: readonly (Scoped & Readonly<{ id?: string; email: string; refresh_token?: string }>)[];
  timezone: string;
  perAccount: Readonly<{ gmail: readonly (AccountMiss & Readonly<{ reason: GmailWatchMiss }>)[]; calendar: readonly AccountMiss[] }>;
}>): string => {
  const at = (ms: number) => localIso(ms, input.timezone).replace('T', ' ');
  const named = <M extends AccountMiss>(misses: readonly M[], feature: 'mail' | 'calendar') => misses.flatMap(miss => {
    const account = input.accounts.find(known => known.id === miss.account && googleHas(known.scopes, feature));
    return account ? [{ ...miss, email: JSON.stringify(account.email) }] : [];
  });
  const listed = (misses: readonly Readonly<{ email: string }>[]) => misses.map(miss => miss.email).join(' and ');
  const each = (what: string, misses: readonly (AccountMiss & Readonly<{ email: string }>)[]) => misses.length
    ? `Waldo is not getting ${what} pushed from ${listed(misses)} right now: starting that failed at ${at(Math.min(...misses.map(miss => miss.at)))}. Waldo tries again by itself after ${at(Math.max(...misses.map(miss => miss.at)) + RETRY_AFTER_FAILURE_MS)}; reconnecting ${misses.length > 1 ? 'those accounts' : 'that account'} can fix it sooner. Other accounts are pushed as usual.` : null;
  const mail = named(input.perAccount.gmail, 'mail');
  const local = mail.filter(miss => miss.reason === 'local_rail');
  const lines = [
    each('new email', mail.filter(miss => miss.reason !== 'local_rail')),
    local.length ? `Waldo is not getting new email pushed from ${listed(local)}: ${local.length > 1 ? 'those accounts are' : 'that account is'} connected the older way, which cannot be watched. Reconnecting ${local.length > 1 ? 'them' : 'it'}, or disconnecting ${local.length > 1 ? 'them' : 'it'} if no longer used, fixes it.` : null,
    each('calendar changes', named(input.perAccount.calendar, 'calendar')),
  ].filter((line): line is string => line !== null);
  return lines.length ? `Google push status, from the host: ${lines.join(' ')} Mail and calendar still work whenever the owner asks. The owner manages Google in the connections of the app or the console; send_console_link sends a console sign-in link where this chat supports it. Mention this only when it bears on what the owner asks.` : '';
};
