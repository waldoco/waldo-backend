import { describe, expect, it } from 'vitest';
import { gateHealthReads } from '../src/tools/health-gate';
import { HEALTH_READ_TOOLS } from '../src/tools/loaded';
import { harnessToolLoader, USE_TOOL } from '../src/tools/loader';

const tool = (name: string, turnOnly = false) => ({ name, ...(turnOnly ? { turn_only_output: true as const } : {}), calls: 0, async handle(_args?: unknown, _ctx?: unknown) { this.calls += 1; return { ok: true, data: 'body', source_taint: null }; } });

describe('health model-use consent on every health read', () => {
  it('withdrawn: every health read refuses in plain words and never runs; other tools are untouched', async () => {
    const reads = [tool('get_health', true), tool('get_health_baselines', true), ...HEALTH_READ_TOOLS.map(name => tool(name))];
    const other = tool('read_notes'), pull = tool('request_phone_sync');
    let consent: { consent: 'on' | 'off' | 'unasked'; readable: boolean } = { consent: 'off', readable: false };
    const gated = gateHealthReads([...reads, pull, other], () => consent);
    for (const handler of gated.slice(0, reads.length)) {
      expect(await handler.handle(undefined as never, undefined as never)).toMatchObject({ ok: false, code: 'forbidden', error: expect.stringContaining('turned off health') });
    }
    expect(reads.every(handler => handler.calls === 0)).toBe(true);
    expect(gated.at(-2)).toBe(pull);
    expect(gated.at(-1)).toBe(other);
    consent = { consent: 'unasked', readable: false };
    expect(await gated[0]!.handle(undefined as never, undefined as never)).toMatchObject({ ok: false, error: expect.stringContaining('has not turned on health') });
    consent = { consent: 'on', readable: true };
    expect(await gated[0]!.handle(undefined as never, undefined as never)).toMatchObject({ ok: true });
    expect(reads[0]!.calls).toBe(1);
  });
  it('a health read called through use_tool reaches the same gated handler and is refused while consent is off', async () => {
    const health = tool('get_health_baselines', true), other = tool('read_notes');
    const gated = gateHealthReads([health, other], () => ({ consent: 'off', readable: false }));
    const loader = harnessToolLoader([health, other].map(handler => ({ name: handler.name, description: handler.name, parameters: { type: 'object', properties: {} } })));
    expect(loader.offered.some(offered => offered.name === USE_TOOL)).toBe(true);
    const routed = loader.route({ call_id: 'c1', name: USE_TOOL, arguments: JSON.stringify({ name: 'get_health_baselines', arguments: { signals: ['hrv'] } }) });
    expect(routed).toMatchObject({ via: USE_TOOL, call: { name: 'get_health_baselines' } });
    const handler = gated.find(candidate => candidate.name === routed.call.name)!;
    expect(await handler.handle(undefined as never, undefined as never)).toMatchObject({ ok: false, code: 'forbidden', error: expect.stringContaining('turned off health') });
    expect(health.calls).toBe(0);
  });
  it('query_health is a health read: through use_tool it is refused while consent is off and its handler never runs', async () => {
    const query = tool('query_health', true);
    const gated = gateHealthReads([query], () => ({ consent: 'off', readable: false }));
    const loader = harnessToolLoader([{ name: 'query_health', description: 'q', parameters: { type: 'object', properties: {} } }]);
    const routed = loader.route({ call_id: 'c2', name: USE_TOOL, arguments: JSON.stringify({ name: 'query_health', arguments: { view: 'daily', from: '2026-11-01', to: '2026-11-29', signals: ['spo2'] } }) });
    expect(routed).toMatchObject({ via: USE_TOOL, call: { name: 'query_health' } });
    expect(await gated.find(c => c.name === routed.call.name)!.handle(undefined as never, undefined as never)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(query.calls).toBe(0);
    expect(HEALTH_READ_TOOLS).toContain('query_health');
  });
});
