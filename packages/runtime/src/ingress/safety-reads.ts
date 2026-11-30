import { calendarSet } from '../channels/calendar-set';
import { calendarChannelsBook } from '../channels/calendar-watches';
import { calendarSafetyPoll, CALENDAR_POLL_KEY, needsPoll } from './calendar-poll';
import { mailSafetySweep, MAIL_SWEEP_KEY } from './mail-sweep';
import type { IngressMessage } from './queue';

type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): unknown }>;

// ONE_LOOP: the slow reads behind the pushes, from the owner object's alarm. The mail sweep reads every connected account;
// the calendar poll reads every calendar the owner reads (the read set, not the channels book, so a calendar that never got
// a channel is polled too). Each runs at most once per window, and one failing does not stop the other.
export const safetyReads = async (deps: Readonly<{ kv: Kv; doName: string; accounts: readonly string[]; now: number; append(messages: readonly IngressMessage[]): Promise<unknown> }>): Promise<void> => {
  const { kv, doName, accounts, now, append } = deps, book = calendarChannelsBook(kv), set = calendarSet(kv);
  const calendars = accounts.flatMap(account => set.calendars(account).map(calendarId => ({ account, calendarId, state: book.state(account, calendarId) })));
  await Promise.allSettled([
    mailSafetySweep({ doName, accounts, lastSweptAt: kv.get<number>(MAIL_SWEEP_KEY) ?? null, now, append, markSwept: at => kv.put(MAIL_SWEEP_KEY, at) }),
    calendarSafetyPoll({ doName, calendars, lastPolledAt: kv.get<number>(CALENDAR_POLL_KEY) ?? null, now, append, markPolled: at => kv.put(CALENDAR_POLL_KEY, at) }),
  ]);
};

// Whether a poll message still names a calendar the owner reads and that still needs one.
export const pollWanted = (kv: Kv, account: string, calendarId: string, now: number): boolean =>
  calendarSet(kv).calendars(account).includes(calendarId) && needsPoll(calendarChannelsBook(kv).state(account, calendarId), now);
