import { describe, expect, it } from 'vitest';
import { getDeviceContextResultSchema } from '@waldo/contracts';
import { md5Hex } from '../src/channels/md5';
import { deviceContextReadBook, getDeviceContextHandler } from '../src/tools/live/device-context';

// Synthetic values: made-up cells, cities and phones. "now" is 12:00 UTC on 5 Nov 2026.
const clock = { timezone: 'Asia/Kolkata', now: () => new Date('2026-11-05T12:00:00Z') };
const stored = (id: string, timezone_observed_at: string, place: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({
  device_id: `0c9d6a7e-1f2b-4c3d-8e9f-0a1b2c3d4e5${id}`, received_at: timezone_observed_at, platform: 'ios', timezone: 'Asia/Dubai', timezone_observed_at, place, ...extra,
});
const named = { cell: 'thrr5', locality: 'Testville', region: 'Test Region', country: 'AE', observed_at: '2026-11-05T10:30:00.000Z' };

const fake = (answer: unknown) => {
  const calls: { fn: string; message: string; args: Record<string, string | number> }[] = [];
  const call = async (fn: string, message: string, args: Record<string, string | number>) => {
    calls.push({ fn, message, args });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, handler: getDeviceContextHandler(deviceContextReadBook(call, 'do-x'), clock) };
};
const ctx = {} as never;

describe('get_device_context', () => {
  it('declares a turn-only output and serves the triggers the ADR names, not the sweeps', () => {
    const { handler } = fake({ places: [] });
    expect(handler.turn_only_output).toBe(true);
    expect(handler.autonomy_gated).toBe(false);
    expect([...handler.trigger_allowlist].sort()).toEqual(['brief', 'fetch_alert', 'handoff_plan', 'intervention', 'patrol', 'user_message']);
  });

  it('signs one read for the agent purpose over the exact payload text', async () => {
    const { calls, handler } = fake({ places: [] });
    await handler.handle({}, ctx);
    const payload = JSON.stringify({ purpose: 'model' });
    expect(calls).toEqual([{ fn: 'device_context_place_read', message: `device_context.place_read.do-x.${md5Hex(payload)}`, args: { p_do_name: 'do-x', p_payload: payload } }]);
  });

  it('gives each phone\'s zone and named place with their ages, newest phone first, and never the cell', async () => {
    const { handler } = fake({ places: [stored('1', '2026-11-05T11:30:00.000Z', named), stored('2', '2026-11-04T12:00:00.000Z', null, { platform: 'android', timezone: 'Asia/Kolkata' })] });
    const answer = await handler.handle({}, ctx);
    expect(answer).toEqual({ ok: true, source_taint: null, data: { state: 'available', devices: [
      { device: 1, platform: 'ios', timezone: 'Asia/Dubai', timezone_observed_at: '2026-11-05T11:30:00.000Z', timezone_age_minutes: 30,
        place: { locality: 'Testville', region: 'Test Region', country: 'AE', observed_at: '2026-11-05T10:30:00.000Z', age_minutes: 90 } },
      { device: 2, platform: 'android', timezone: 'Asia/Kolkata', timezone_observed_at: '2026-11-04T12:00:00.000Z', timezone_age_minutes: 1440, place: null },
    ] } });
    expect(getDeviceContextResultSchema.safeParse((answer as { data: unknown }).data).success).toBe(true);
    expect(JSON.stringify(answer)).not.toContain('thrr5');
  });

  it('keeps a place the OS could not name as a place without names', async () => {
    const { handler } = fake({ places: [stored('1', '2026-11-05T11:30:00.000Z', { cell: 'thrr5', observed_at: '2026-11-05T11:30:00.000Z' })] });
    expect(((await handler.handle({}, ctx)) as { data: { devices: { place: unknown }[] } }).data.devices[0]!.place).toEqual({ observed_at: '2026-11-05T11:30:00.000Z', age_minutes: 30 });
  });

  it('says why when there is nothing to give, and never invents a place', async () => {
    for (const [answer, reason] of [
      [{ error: 'consent_required' }, 'consent_required'], [{ error: 'consent_withdrawn' }, 'consent_withdrawn'], [{ error: 'not_linked' }, 'not_linked'],
      [{ error: 'relation does not exist' }, 'read_failed'], [null, 'read_failed'], [new Error('network'), 'read_failed'], [{ places: 'x' }, 'read_failed'],
      [{ places: [] }, 'no_data'], [{ places: [stored('1', '2026-11-05T11:30:00.000Z', { ...named, cell: 'tdr1vx' })] }, 'no_data'],
    ] as const) expect(await fake(answer).handler.handle({}, ctx)).toEqual({ ok: true, source_taint: null, data: { state: 'unavailable', reason } });
    expect(await getDeviceContextHandler(deviceContextReadBook(null, 'do-x'), clock).handle({}, ctx)).toEqual({ ok: true, source_taint: null, data: { state: 'unavailable', reason: 'not_linked' } });
  });

  // The phones' next alarm and bedtime come from the owner object, only while the owner lets Waldo use their health.
  const plan = { device_id: 'synthetic-phone-1', next_alarm_at: '2026-11-06T06:30:00+04:00', bedtime: { start: '23:00', end: '06:30' }, observed_at: Date.parse('2026-11-05T11:00:00Z') };
  const withSleep = async (answer: unknown, readable: boolean, plans: readonly typeof plan[]) => {
    const out = await getDeviceContextHandler(deviceContextReadBook(async () => answer, 'do-x'), clock, { readable: () => readable, plans: () => plans }).handle({}, ctx);
    if (!out.ok) throw new Error('the read failed');
    return out.data;
  };

  it('adds each phone\'s sleep plan with its age while health is shared, beside the places', async () => {
    const data = await withSleep({ places: [stored('1', '2026-11-05T11:30:00.000Z', named)] }, true, [plan]);
    expect(data).toMatchObject({ state: 'available', sleep_plan: { shared: true, plans: [{ next_alarm_at: plan.next_alarm_at, bedtime: plan.bedtime, observed_at: '2026-11-05T11:00:00.000Z', age_minutes: 60 }] } });
    expect(JSON.stringify(data)).not.toContain('synthetic-phone-1');
    expect(getDeviceContextResultSchema.safeParse(data).success).toBe(true);
  });

  it('says the sleep plan is not shared while health is off, and keeps it when places are unavailable', async () => {
    expect(await withSleep({ places: [] }, false, [])).toEqual({ state: 'unavailable', reason: 'no_data', sleep_plan: { shared: false } });
    const none = await withSleep({ error: 'consent_required' }, true, []);
    expect(none).toEqual({ state: 'unavailable', reason: 'consent_required', sleep_plan: { shared: true, plans: [] } });
    expect(getDeviceContextResultSchema.safeParse(none).success).toBe(true);
  });

  it('the result schema refuses a sleep plan that is neither shared nor withheld', () => {
    for (const bad of [{ shared: false, plans: [] }, { shared: true }, { shared: true, plans: [{ next_alarm_at: 'soon', bedtime: null, observed_at: '2026-11-05T11:00:00.000Z', age_minutes: 1 }] }])
      expect(getDeviceContextResultSchema.safeParse({ state: 'unavailable', reason: 'no_data', sleep_plan: bad }).success, JSON.stringify(bad)).toBe(false);
  });
});
