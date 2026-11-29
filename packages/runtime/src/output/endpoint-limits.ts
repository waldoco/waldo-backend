// Per-owner limits on the new app endpoints (socket connect, card actions, reactions, activity undo), a sliding minute window
// in the owner object's storage. A refused call answers 429 with Retry-After from `retryAfterS`.
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;
export const ENDPOINT_LIMITS_PER_MINUTE = { sync_connect: 10, card_action: 30, reaction: 60, activity_undo: 20, running_stop: 20 } as const;
export type LimitedEndpoint = keyof typeof ENDPOINT_LIMITS_PER_MINUTE;
export const endpointLimit = (kv: Kv, endpoint: LimitedEndpoint, now: number): Readonly<{ ok: true } | { ok: false; retryAfterS: number }> => {
  const key = `endpoint_limit_v1:${endpoint}`;
  const recent = (kv.get<number[]>(key) ?? []).filter(at => now - at < 60_000);
  if (recent.length >= ENDPOINT_LIMITS_PER_MINUTE[endpoint]) return { ok: false, retryAfterS: Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000)) };
  kv.put(key, [...recent, now]);
  return { ok: true };
};
