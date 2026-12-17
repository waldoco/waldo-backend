// When each history row was written, in the zone the owner was in then, so a run can tell an old message from a current one
// ("today" in a row from last week is last week's today) and work out times across a move between zones. The stamp is drawn
// from the row's own createdAt and the zone log, never from the clock, so a row's bytes, and the provider's cache of them,
// never change once written. It is for the model's view only and is never stored in the row.
type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;
export type ZoneSpan = Readonly<{ from: number; zone: string }>;
export const ZONE_LOG_KEY = 'zone_log_v1';
const ZONE_LOG_MAX = 200;

const validZone = (zone: string): boolean => { try { new Intl.DateTimeFormat('en-GB', { timeZone: zone }); return true; } catch { return false; } };

// The zones the owner has been in, oldest first: a new span starts when the zone in effect differs from the last one logged.
// Rows from before the first span read in the first span's zone. The log only grows, so an old row's stamp never moves.
export const zoneLog = (kv: Kv, zone: string, now: number): readonly ZoneSpan[] => {
  const log = kv.get<ZoneSpan[]>(ZONE_LOG_KEY) ?? [];
  if (!validZone(zone) || log.at(-1)?.zone === zone) return log;
  const next = [...log, { from: now, zone }].slice(-ZONE_LOG_MAX);
  kv.put(ZONE_LOG_KEY, next);
  return next;
};

const offsetOf = (at: number, zone: string): string => {
  const name = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(new Date(at)).find(part => part.type === 'timeZoneName')?.value ?? 'GMT';
  return name === 'GMT' ? '+00:00' : name.replace('GMT', '');
};

// "Thu 17 Dec 2026 09:12 +05:30" for a row written at `at`.
export const stampAt = (log: readonly ZoneSpan[]) => (at: number): string => {
  const zone = [...log].reverse().find(span => span.from <= at)?.zone ?? log[0]?.zone ?? 'UTC';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(at)).map(part => [part.type, part.value]));
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year} ${parts.hour}:${parts.minute} ${offsetOf(at, zone)}`;
};
