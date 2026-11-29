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
