import { describe, expect, it } from 'vitest';
import { buildSessionState, getHealthResultSchema } from '@waldo/contracts';
import { getHealthHandler, healthReadBook } from '../src/tools/live/health';
import { gateHealthReads } from '../src/tools/health-gate';
import { harnessToolLoader, USE_TOOL } from '../src/tools/loader';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { sanitise } from '../src/scribe/sanitiser';

// get_health's derived reads: one day's scores row, the score history and what exists. Synthetic values only. The owner's
// local day is Asia/Kolkata; "now" is 11:30 IST on 29 Nov 2026.
const clock = { timezone: 'Asia/Kolkata', now: () => new Date('2026-11-29T06:00:00Z') };
const today = '2026-11-29';
const consentRow = (source: string, purpose: string, status: string) => ({ source, purpose, status, epoch: 1 });
const granted = [consentRow('apple', 'storage_compute', 'granted'), consentRow('apple', 'model_processing', 'granted')];
const scores = (day: string) => ({ scores: {
  day, timezone: 'Asia/Kolkata', compiled_at: '2026-11-29T05:50:00.000Z', freshness: 'fresh',
  form: { score: 61, zone: 'good', confidence: 0.7, algorithm_version: 'form.v11' }, recovery: { score: 70, zone: 'good' }, weight: { score: 40, zone: 'moderate' },
  drivers: ['sleep'], components: { recovery: { sleep: 0.4 } }, usual: { resting_hr: { low: 50, high: 58 } }, day_load: { version: 'v2', passive: 12 },
  windows: { peaks: [] }, stress_curve: { points: [] }, form_curve: { version: 'form-curve.v1', points: [] },
} });
type Answers = Partial<Record<string, unknown | ((payload: string) => unknown)>>;
const book = (answers: Answers, consents: unknown[] = granted) => {
  const calls: string[] = [];
  const call = async (fn: string, _message: string, args: Record<string, string | number>) => {
    calls.push(fn);
    if (fn === 'health_consent_list') return { consents };
    const answer = answers[fn];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? (answer as (payload: string) => unknown)(String(args.p_payload ?? '')) : answer;
  };
  return { calls, read: getHealthHandler(healthReadBook(call, 'do-x'), clock) };
};

describe('get_health what=day', () => {
  it('returns the whole scores row, live, with training load on the newest scored day', async () => {
    const { calls, read } = book({ health_scores_read: scores(today), health_context_read: { context: { day: today, training_load: { state: 'available', acute: 300 } } } });
    const result = await read.handle({ what: 'day', day: today }, {} as never);
    expect(result).toMatchObject({ ok: true, source_taint: null, data: {
      state: 'available', what: 'day', day: today, form: { score: 61 }, recovery: { score: 70 }, weight: { score: 40 },
      parts: { recovery: { sleep: 0.4 } }, usual: { resting_hr: { low: 50 } }, day_load: { passive: 12 }, energy_windows: { peaks: [] }, stress_curve: { points: [] },
      training_load: { state: 'available', acute: 300 },
    } });
    expect(result.ok && getHealthResultSchema.safeParse(result.data).success).toBe(true);
    expect(JSON.stringify(result)).not.toContain('form_curve');
    expect(calls).toEqual(['health_consent_list', 'health_scores_read', 'health_context_read']);
  });

  it('an earlier day says training load is read on the newest scored day only, and shows no energy windows or stress curve', async () => {
    const { read } = book({ health_scores_read: scores('2026-11-27'), health_context_read: { context: { day: today, training_load: { state: 'available' } } } });
    const result = await read.handle({ what: 'day', day: '2026-11-27' }, {} as never);
    expect(result).toMatchObject({ ok: true, data: { what: 'day', training_load: { state: 'unavailable', reason: 'newest_day_only' } } });
    expect(result.ok && result.data).not.toHaveProperty('energy_windows');
    expect(result.ok && result.data).not.toHaveProperty('stress_curve');
  });

  it('a day with no row says why, and a later day is refused before any read', async () => {
    expect(await book({ health_scores_read: { unavailable: 'no_readings' } }).read.handle({ what: 'day', day: today }, {} as never)).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'no_readings' } });
    const late = book({});
    expect(await late.read.handle({ what: 'day', day: '2026-11-30' }, {} as never)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(late.calls).toEqual([]);
  });

  it('refuses while any source keeps storage without model use, and never reads the row', async () => {
    const mixed = [...granted, consentRow('whoop', 'storage_compute', 'granted'), consentRow('whoop', 'model_processing', 'withdrawn')];
    const { calls, read } = book({ health_scores_read: scores(today) }, mixed);
    expect(await read.handle({ what: 'day', day: today }, {} as never)).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' } });
    expect(await read.handle({ what: 'days', window: 7 }, {} as never)).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' } });
    expect(calls.filter(fn => fn !== 'health_consent_list')).toEqual([]);
  });
});

describe('get_health what=days', () => {
  it('returns each scored day of the window with its parts, asked with parts', async () => {
    const payloads: string[] = [];
    const history = (payload: string) => { payloads.push(payload); return { history: { from: '2026-11-23', to: today, days: [
      { day: '2026-11-27', form: { score: 55 }, recovery: null, weight: { score: 30 }, components: { form: { a: 1 } }, backfilled: true },
      { day: today, form: { score: 61 }, recovery: { score: 70 }, weight: null },
    ] } }; };
    const result = await book({ health_scores_history: history }).read.handle({ what: 'days', window: 7 }, {} as never);
    expect(result).toMatchObject({ ok: true, data: { state: 'available', what: 'days', from: '2026-11-23', to: today, days: [
      { day: '2026-11-27', form: { score: 55 }, recovery: null, parts: { form: { a: 1 } }, backfilled: true }, { day: today, weight: null },
    ] } });
    expect(result.ok && getHealthResultSchema.safeParse(result.data).success).toBe(true);
    expect(payloads).toEqual(['{"days":7,"parts":true}']);
  });
  it('no scored day says why', async () => {
    expect(await book({ health_scores_history: { unavailable: 'consent_withdrawn' } }).read.handle({ what: 'days', window: 90 }, {} as never)).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' } });
  });
});

describe('get_health what=status', () => {
  it('lists what exists, how fresh, consent per source, upload progress and the sleep need, and no readings', async () => {
    const { read } = book({
      health_inventory_read: { sources: [{ source: 'apple', kinds: [{ signal: 'sleep_duration', newest_at: '2026-11-29T01:00:00Z', days: 28, first_day: '2025-06-01', days_in_all: 400 }] }] },
      health_history_progress: { horizon: '2025-06-01', long_history: true, kinds: [{ source: 'apple', kind: 'sleep', cursor: 'x', chunks: 4, samples: 900 }] },
      health_settings_read: { sleep_need_minutes: null, updated_at: null },
    });
    const result = await read.handle({ what: 'status' }, {} as never);
    expect(result).toMatchObject({ ok: true, data: {
      state: 'available', what: 'status',
      consent: [{ source: 'apple', purpose: 'storage_compute', status: 'granted' }, { source: 'apple', purpose: 'model_processing', status: 'granted' }],
      inventory: [{ source: 'apple', kinds: [{ signal: 'sleep_duration', days: 28 }] }],
      long_history: { granted: true, horizon: '2025-06-01', uploads: [{ source: 'apple', kind: 'sleep', chunks: 4, samples: 900 }] },
      sleep_need_minutes: null,
    } });
    expect(result.ok && getHealthResultSchema.safeParse(result.data).success).toBe(true);
  });
  it('a part that cannot be read says so on its own, and the rest still answer', async () => {
    const { read } = book({ health_inventory_read: new Error('down'), health_history_progress: { error: 'not_linked' }, health_settings_read: { sleep_need_minutes: 480 } });
    expect(await read.handle({ what: 'status' }, {} as never)).toMatchObject({ ok: true, data: {
      inventory: { state: 'unavailable', reason: 'read_failed' }, long_history: { state: 'unavailable', reason: 'not_linked' }, sleep_need_minutes: 480,
    } });
  });
});

// Every what is the one get_health tool: on a run Waldo started, reached through use_tool, the same per-call health
// consent gate applies. Off, the handler never runs; on, the read answers.
describe('get_health whats through use_tool on a Waldo-started run', () => {
  const ctx = (): ToolDispatcherContext => ({ authenticatedUserId: 'user-1', trigger: 'patrol', hasApproval: () => true, sourceTaint: null, toolArgSourceTaint: null, sanitise,
    session: buildSessionState({ trigger: 'patrol', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1_700_000_000_000 }) }) as ToolDispatcherContext;
  const routed = (args: unknown) => harnessToolLoader(['get_health', 'get_health_baselines'].map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } })))
    .route({ call_id: 'c1', name: USE_TOOL, arguments: JSON.stringify({ name: 'get_health', arguments: args }) });
  for (const args of [{ what: 'day', day: today }, { what: 'days', window: 30 }, { what: 'status' }]) {
    it(`what=${args.what}: refused while model use is off, answered while it is on`, async () => {
      const { calls, read } = book({ health_scores_read: scores(today), health_context_read: null, health_scores_history: { history: { from: '2026-10-31', to: today, days: [] } },
        health_inventory_read: { sources: [] }, health_history_progress: { horizon: null, long_history: false, kinds: [] }, health_settings_read: { sleep_need_minutes: null } });
      let consent: { consent: 'on' | 'off' | 'unasked'; readable: boolean } = { consent: 'off', readable: false };
      const [gated] = gateHealthReads([read], () => consent);
      const route = routed(args);
      expect(route).toMatchObject({ via: USE_TOOL, call: { name: 'get_health' } });
      const off = await dispatchTool({ id: 'c1', name: route.call.name as never, args: JSON.parse(route.call.arguments) }, ctx(), { handlers: [gated as never] });
      expect(off).toMatchObject({ ok: false, code: 'forbidden' });
      expect(calls).toEqual([]);
      consent = { consent: 'on', readable: true };
      const on = await dispatchTool({ id: 'c2', name: route.call.name as never, args: JSON.parse(route.call.arguments) }, ctx(), { handlers: [gated as never] });
      expect(on).toMatchObject({ ok: true, data: { what: args.what } });
    });
  }
});

// The readings get_health already took, plus each hour's peak heart rate and its 5 bpm bands. Synthetic values only.
describe('get_health readings: heart rate peak and bins', () => {
  const sample = (signal: string, start: string, value: number, extra: Record<string, unknown> = {}) =>
    ({ signal, day: today, value, start_at: start, end_at: new Date(Date.parse(start) + 3_600_000).toISOString(), timezone: 'Asia/Kolkata', method: null, ...extra });
  const series = { access: 'granted', read_at: '2026-11-29T06:00:00.000Z', sources: [{ source: 'apple', consent_epoch: 1, samples: [
    sample('heart_rate_window', '2026-11-29T03:00:00Z', 70, { max: 118 }),
    sample('heart_rate_window', '2026-11-29T04:00:00Z', 76, { max: 131 }),
    sample('heart_rate_bins_window', '2026-11-29T03:00:00Z', 0, { bins: { from_bpm: 60, outside_workouts: [1200, 1800, 600], in_workouts: [0, 0, 0] } }),
    sample('heart_rate_bins_window', '2026-11-29T04:00:00Z', 0, { bins: { from_bpm: 65, outside_workouts: [900, 900], in_workouts: [600, 1200] } }),
  ] }] };
  const read = (args: unknown) => book({ health_series_read: series }).read.handle(args as never, {} as never);

  it('a day\'s peak is its highest hourly peak, and hourly each hour\'s own', async () => {
    expect(await read({ signals: ['heart_rate_peak', 'heart_rate'], from: today, to: today })).toMatchObject({ ok: true, data: { signals: [
      { signal: 'heart_rate_peak', unit: 'bpm', days: [{ day: today, value: 131 }] }, { signal: 'heart_rate', days: [{ day: today, value: 73 }] },
    ] } });
    expect(await read({ signals: ['heart_rate_peak'], from: today, to: today, aggregation: 'hourly' })).toMatchObject({ ok: true, data: { signals: [
      { signal: 'heart_rate_peak', hours: [{ at: '2026-11-29T08:30', value: 118 }, { at: '2026-11-29T09:30', value: 131 }] },
    ] } });
  });

  it('bins are read hourly, each hour with its bands from its own start, and refused at any other grain', async () => {
    const result = await read({ signals: ['heart_rate_bins'], from: today, to: today, aggregation: 'hourly' });
    expect(result).toMatchObject({ ok: true, data: { signals: [{ signal: 'heart_rate_bins', unit: 'seconds', bins: [
      { at: '2026-11-29T08:30', from_bpm: 60, outside_workouts: [1200, 1800, 600], in_workouts: [0, 0, 0] },
      { at: '2026-11-29T09:30', from_bpm: 65, outside_workouts: [900, 900], in_workouts: [600, 1200] },
    ] }] } });
    expect(result.ok && getHealthResultSchema.safeParse(result.data).success).toBe(true);
    expect(await read({ signals: ['heart_rate_bins'], from: today, to: today })).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});
