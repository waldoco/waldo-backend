import type { LoopBreakerPort } from '../delivery-gate/fences';

// The owner's pause: messages Waldo starts wait until it ends; at most a week, so a forgotten pause cannot silence Waldo for good.
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): unknown }>;
const KEY = 'owner_pause_v1';
export const PAUSE_MAX_MS = 7 * 24 * 60 * 60_000;
export const ownerPause = (kv: Kv) => ({
  until(now: number): number | null { const until = kv.get<number>(KEY); return until !== undefined && until > now ? until : null; },
  set(until: number | null, now: number): number | null {
    if (until === null || until <= now) { kv.delete(KEY); return null; }
    const bounded = Math.min(until, now + PAUSE_MAX_MS);
    kv.put(KEY, bounded);
    return bounded;
  },
});
// The fence in front of Waldo-first delivery: the later of the loop's breaker and the owner's pause.
export const breakerOrPause = (breaker: LoopBreakerPort, pause: ReturnType<typeof ownerPause>): LoopBreakerPort => ({
  tripped(now) {
    const a = breaker.tripped(now)?.until ?? null, b = pause.until(now);
    const until = a === null ? b : b === null ? a : Math.max(a, b);
    return until === null ? null : { until };
  },
});
