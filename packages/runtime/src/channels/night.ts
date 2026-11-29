import { nextDay, type DayWindow } from './interruptions';
import { localIso } from './reminders';

// NIGHT_RULE: whether it is night for the owner right now. Night follows the phone's sleep focus first; without a fresh one,
// the health plane's yes or no about the owner's usual sleep (waldo.health_night_read, computed there from their recent
// nights). Code states the fact; what is urgent enough to reach them at night is the model's call. Only the yes or no is
// held, in memory for the runs that read it: no sleep time, duration or count is stored or logged (ADR-0081).

// The phone's focus as its last report said (POST /app/v1/device/focus): device state, not a sleep reading. One row, replaced
// by each report. It keeps the state and when it stops counting, the next turn of the owner's day (their Brief or their
// Close, from their day plan), never when the phone saw it: a sleep focus's own time is when the owner went to bed.
export const FOCUS_KEY = 'device_focus_v1';
export type FocusState = 'sleeping' | 'focused' | 'off';
export type FocusRecord = Readonly<{ state: FocusState; until: number }>;
// source: what decided it. none: no focus in force and no sleep pattern, so the owner's day (Brief to Close) holds as before.
export type NightFact = Readonly<{ night: boolean; source: 'focus' | 'sleep' | 'none' }>;

// Device clocks drift; a report a few minutes ahead of the server is still now. A report that reaches Waldo later than
// REPORT_LATE_MS after the phone saw it is not taken: with no report time kept, a late one could not be told from a newer one.
const CLOCK_SKEW_MS = 5 * 60_000;
export const REPORT_LATE_MS = 15 * 60_000;
// How long the health plane's answer stands before a run reads it again.
const SLEEP_FRESH_MS = 30 * 60_000;

export const nightFact = (focus: FocusRecord | undefined, sleepNight: boolean | null, now: number): NightFact => {
  if (focus && now < focus.until) return { night: focus.state === 'sleeping', source: 'focus' };
  return sleepNight === null ? { night: false, source: 'none' } : { night: sleepNight, source: 'sleep' };
};

// The next turn of the owner's day: their Brief before it opens, their Close inside it, the next Brief after it.
export const nextTurn = (now: number, timezone: string, window: DayWindow): number => {
  const day = localIso(now, timezone).slice(0, 10), { opens, closes } = window(day);
  return now < opens ? opens : now < closes ? closes : window(nextDay(day)).opens;
};
// When a message held for the night may go: the owner's next Brief, the morning on their own day plan.
export const morningAt = (now: number, timezone: string, window: DayWindow): number => {
  const day = localIso(now, timezone).slice(0, 10), { opens } = window(day);
  return now < opens ? opens : window(nextDay(day)).opens;
};

type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;
// Takes one report from the phone and answers with the focus in force ('off' when none is). A report from past a little clock
// drift ahead is refused; one that arrives late changes nothing.
export const focusReport = (kv: Kv, report: Readonly<{ state: FocusState; at: string }>, now: number, until: number):
  Readonly<{ ok: true; state: FocusState; changed: boolean }> | Readonly<{ ok: false }> => {
  const at = Date.parse(report.at);
  if (!Number.isFinite(at) || at > now + CLOCK_SKEW_MS) return { ok: false };
  const current = kv.get<FocusRecord>(FOCUS_KEY), inForce = current && now < current.until ? current.state : 'off';
  if (now - at > REPORT_LATE_MS) return { ok: true, state: inForce, changed: false };
  kv.put(FOCUS_KEY, { state: report.state, until } satisfies FocusRecord);
  return { ok: true, state: report.state, changed: inForce !== report.state };
};

// The line a run Waldo started reads: night, with what goes and what waits, or that there is no signal yet. Never a time.
export const nightLine = (fact: NightFact): string => fact.night
  ? `It is night for the owner now (${fact.source === 'focus' ? 'their phone\'s sleep focus is on' : 'it is their usual time asleep'}). Only what cannot wait for the morning goes to them now. Anything else waits for their morning Brief: leave yourself a follow-up for then (open_loop) so it is not lost. Say in end_run why what you sent could not wait, or what you held for the morning.`
  : fact.source === 'none'
    ? 'Waldo cannot tell yet whether it is night for the owner: no focus report from their phone and no sleep pattern. Unasked messages wait outside their day, Brief to Close, as before; say so in end_run when that is why you held one.'
    : '';

// The health plane's answer, kept in memory only and read again when it goes stale. fact() never waits: until the first answer
// arrives, the phone's focus or the owner's day decides.
export const nightWatch = (deps: Readonly<{ kv: Kv; now(): number; timezone(): string; read(timezone: string): Promise<unknown> }>) => {
  let sleep: Readonly<{ night: boolean | null; at: number }> | undefined;
  let pending: Promise<void> | undefined;
  const refresh = () => {
    pending ??= (async () => {
      let night: boolean | null = null;
      try {
        const answer = await deps.read(deps.timezone());
        const value = answer && typeof answer === 'object' ? (answer as { night?: unknown }).night : undefined;
        night = typeof value === 'boolean' ? value : null;
      } catch { night = null; }
      sleep = { night, at: deps.now() };
      pending = undefined;
    })();
  };
  return {
    fact(): NightFact {
      if (!sleep || deps.now() - sleep.at > SLEEP_FRESH_MS) refresh();
      return nightFact(deps.kv.get<FocusRecord>(FOCUS_KEY), sleep?.night ?? null, deps.now());
    },
    settled: async (): Promise<void> => { await pending; },
    // Reads the health plane now if its answer is missing or stale, and waits for it: a run that decides with it calls this first.
    prime: async (): Promise<void> => { if (!sleep || deps.now() - sleep.at > SLEEP_FRESH_MS) refresh(); await pending; },
  };
};
export type NightWatch = ReturnType<typeof nightWatch>;
