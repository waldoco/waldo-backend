import { md5Hex } from '../channels/md5';

// The Cron fallback sweeper (rulings: Cron only as a fallback). Each owner's Durable Object keeps its own alarm; this finds
// owners whose alarm looks dead (no heartbeat within the window) and pokes them, a bounded number per run. It decides
// nothing about what Waldo does: a poked owner re-arms its alarm and its own job table carries on.
export const ALARM_STALE_MS = 2 * 3_600_000;
export const SWEEP_MAX_POKES = 200;

export type SweepDeps = Readonly<{
  // Owners with their last alarm heartbeat (ms), oldest first; null when the owner has never reported one.
  owners(limit: number): Promise<readonly Readonly<{ do_name: string; heartbeat: number | null }>[]>;
  poke(doName: string): Promise<void>;
  now(): number;
}>;
export type SweepOutcome = Readonly<{ checked: number; poked: number; failed: number }>;

export const sweepDeadAlarms = async (deps: SweepDeps): Promise<SweepOutcome> => {
  const owners = await deps.owners(SWEEP_MAX_POKES * 5);
  const stale = owners.filter(owner => owner.heartbeat === null || deps.now() - owner.heartbeat > ALARM_STALE_MS).slice(0, SWEEP_MAX_POKES);
  let poked = 0, failed = 0;
  for (const owner of stale) { try { await deps.poke(owner.do_name); poked += 1; } catch { failed += 1; } }
  return { checked: owners.length, poked, failed };
};

// The central heartbeat (waldo.owner_heartbeats). The owner object calls reportHeartbeat when its alarm runs; the store
// writes at most once per 10 minutes. The sweeper reads staleOwners. Both are router-signed calls.
type SignedRpc = (fn: string, message: string, args: Record<string, string>) => Promise<unknown>;

export const reportHeartbeat = async (rpc: SignedRpc, doName: string): Promise<void> => {
  await rpc('owner_heartbeat', `owner.heartbeat.${doName}.${md5Hex('{}')}`, { p_do_name: doName, p_payload: '{}' });
};

export const staleOwners = (rpc: SignedRpc, now: () => number = Date.now) => async (limit: number): Promise<readonly Readonly<{ do_name: string; heartbeat: number | null }>[]> => {
  const payload = JSON.stringify({ limit: Math.min(limit, 1000), stale_minutes: ALARM_STALE_MS / 60_000 });
  const answer = await rpc('owner_heartbeat_stale', `owner.heartbeat_stale.${md5Hex(payload)}`, { p_payload: payload }) as { owners?: unknown } | null;
  if (!answer || !Array.isArray(answer.owners)) throw new Error('heartbeat read failed');
  return answer.owners.flatMap((row: unknown) => {
    const entry = row as { do_name?: unknown; beat_at?: unknown } | null;
    if (!entry || typeof entry.do_name !== 'string') return [];
    const beat = typeof entry.beat_at === 'string' ? Date.parse(entry.beat_at) : NaN;
    return [{ do_name: entry.do_name, heartbeat: Number.isFinite(beat) ? beat : null }];
  }).filter(owner => owner.heartbeat === null || now() - owner.heartbeat > ALARM_STALE_MS);
};
