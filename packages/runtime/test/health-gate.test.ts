import { describe, expect, it } from 'vitest';
import { gateHealthReads } from '../src/tools/health-gate';
import { HEALTH_READ_TOOLS } from '../src/tools/loaded';

const tool = (name: string, turnOnly = false) => ({ name, ...(turnOnly ? { turn_only_output: true as const } : {}), calls: 0, async handle() { this.calls += 1; return { ok: true, data: 'body', source_taint: null }; } });

describe('health model-use consent on every health read', () => {
  it('withdrawn: every health read refuses in plain words and never runs; other tools are untouched', async () => {
    const reads = [tool('get_health', true), tool('get_health_baselines', true), ...HEALTH_READ_TOOLS.map(name => tool(name))];
    const other = tool('read_notes');
    let consent: { consent: 'on' | 'off' | 'unasked'; readable: boolean } = { consent: 'off', readable: false };
    const gated = gateHealthReads([...reads, other], () => consent);
    for (const handler of gated.slice(0, reads.length)) {
      expect(await handler.handle(undefined as never, undefined as never)).toMatchObject({ ok: false, code: 'forbidden', error: expect.stringContaining('turned off health') });
    }
    expect(reads.every(handler => handler.calls === 0)).toBe(true);
    expect(gated.at(-1)).toBe(other);
    consent = { consent: 'unasked', readable: false };
    expect(await gated[0]!.handle(undefined as never, undefined as never)).toMatchObject({ ok: false, error: expect.stringContaining('has not turned on health') });
    consent = { consent: 'on', readable: true };
    expect(await gated[0]!.handle(undefined as never, undefined as never)).toMatchObject({ ok: true });
    expect(reads[0]!.calls).toBe(1);
  });
});
