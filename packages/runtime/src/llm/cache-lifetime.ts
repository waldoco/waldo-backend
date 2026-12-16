// Whether a run Waldo starts writes the owner's part of the prompt cache for an hour or for five minutes. An hour write costs
// 2× the input price and a five-minute one 1.25×, and the hour is worth it only when the owner's next run comes after five
// minutes and within the hour. That is likely when the owner's next model run is due within the hour, or when the previous
// burst of runs started within the last hour (mail and other events arrive at the owner's own cadence, which no schedule
// knows). Runs within five minutes of a burst's start are the same burst: they share its decision, since a five-minute entry
// already reaches them, and a change mid-burst would write the same prefix twice. The head every owner shares keeps its hour.
const HOUR_MS = 60 * 60_000;
export const BURST_MS = 5 * 60_000;
export const LAST_RUN_KEY = 'cache_last_burst_v1';
// Schedule kinds that run no model: their due times say nothing about the owner's next run.
export const UPKEEP_KINDS: ReadonlySet<string> = new Set(['watch_upkeep', 'provider_sync', 'connect_poll', 'forget_purge']);

type Burst = Readonly<{ at: number; hour: boolean }>;
export type CacheClock = Readonly<{ get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> }>;

// nextModelRun is the owner's next model run due more than a burst from now, or null when there is none.
export async function cacheHourFor(storage: CacheClock, now: number, nextModelRun: number | null): Promise<boolean> {
  const burst = await storage.get<Burst>(LAST_RUN_KEY);
  if (burst !== undefined && now - burst.at >= 0 && now - burst.at < BURST_MS) return burst.hour;
  const hour = (burst !== undefined && now - burst.at <= HOUR_MS) || (nextModelRun !== null && nextModelRun - now <= HOUR_MS);
  await storage.put(LAST_RUN_KEY, { at: now, hour } satisfies Burst);
  return hour;
}
