import { describe, expect, it, vi } from 'vitest';
import { eligibleHandlers, offeredHandlers, servedHere } from '../src/tools/eligibility';

const connect = { reason: 'google_not_connected', feature: 'calendar' } as never;

describe('fence review: a tool offered to every owner still refuses at call time', () => {
  it('an unconnected tool never reaches its handler, and the refusal carries no connect intent', async () => {
    const run = vi.fn(async () => ({ ok: true, data: { sent: true } }));
    const { handlers } = await offeredHandlers([{ name: 'send_email', eligible: () => ({ ok: false, reason: 'not_connected', connect }) as never, handle: run }]);
    const result = await handlers[0]!.handle() as Record<string, unknown>;
    expect(run).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/connect_intent|"connect"/);
  });

  it('a service connected mid-turn serves the call; a check that later fails refuses it', async () => {
    let connected = false;
    const run = vi.fn(async () => ({ ok: true }));
    const { handlers } = await offeredHandlers([{ name: 'read_calendar', eligible: () => (connected ? { ok: true } : { ok: false, reason: 'not_connected', connect }) as never, handle: run }]);
    expect((await handlers[0]!.handle() as { ok: boolean }).ok).toBe(false);
    connected = true;
    expect((await handlers[0]!.handle() as { ok: boolean }).ok).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a surface-only tool on the wrong surface is refused, and kept untouched where it is served', async () => {
    const run = vi.fn(async () => ({ ok: true }));
    const tool = { name: 'attach_file', handle: run };
    expect(servedHere(tool, true)).toBe(tool);
    const { handlers } = await offeredHandlers([servedHere(tool, false)]);
    expect((await handlers[0]!.handle() as { ok: boolean; code: string })).toMatchObject({ ok: false, code: 'rejected' });
    expect(run).not.toHaveBeenCalled();
  });

  it('task workers still drop a tool they cannot use', async () => {
    const { handlers } = await eligibleHandlers([{ name: 'read_calendar', eligible: () => ({ ok: false, reason: 'not_connected', connect }) as never, handle: async () => ({ ok: true }) }]);
    expect(handlers).toHaveLength(0);
  });
});
