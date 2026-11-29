import { describe, expect, it } from 'vitest';
import { reportHeartbeat, staleOwners, sweepDeadAlarms } from '../src/ingress/sweeper';

describe('central heartbeat', () => {
  it('reports a beat and feeds the sweeper the stale owners', async () => {
    const calls: string[] = [];
    const rpc = async (fn: string, _m: string, args: Record<string, string>) => {
      calls.push(`${fn}:${args.p_do_name ?? args.p_payload}`);
      return fn === 'owner_heartbeat' ? { ok: true } : { owners: [{ do_name: 'dead', beat_at: null }, { do_name: 'old', beat_at: new Date(0).toISOString() }] };
    };
    await reportHeartbeat(rpc, 'o1');
    const poked: string[] = [];
    expect(await sweepDeadAlarms({ owners: staleOwners(rpc, () => 10 * 3_600_000), poke: async (d) => { poked.push(d); }, now: () => 10 * 3_600_000 })).toEqual({ checked: 2, poked: 2, failed: 0 });
    expect(calls).toEqual(['owner_heartbeat:o1', 'owner_heartbeat_stale:{"limit":1000,"stale_minutes":120}']);
    expect(poked).toEqual(['dead', 'old']);
    await expect(staleOwners(async () => null)(5)).rejects.toThrow('heartbeat read failed');
  });
});
