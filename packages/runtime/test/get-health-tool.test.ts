import { describe, expect, it } from 'vitest';
import { getHealthResultSchema, HEALTH_READ_MAX_SESSIONS } from '@waldo/contracts';
import { md5Hex } from '../src/channels/md5';
import { getHealthHandler, healthReadBook } from '../src/tools/live/health';

// Synthetic readings only. The owner's local day is Asia/Kolkata; "now" is 12:00 IST on 13 Oct 2026.
const clock = { timezone: 'Asia/Kolkata', now: () => new Date('2026-10-13T06:30:00Z') };
const row = (source: string, purpose: string, status: string, epoch: number) =>
  ({ consent_class: 'health_processing', source, purpose, version: 2, status, epoch, granted_at: '2026-10-01T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' });
const consent = (storage: string, model: string, source = 'apple', epoch = 3) => ({ consents: [row(source, 'storage_compute', storage, epoch), row(source, 'model_processing', model, epoch)] });
const both = (...lists: { consents: unknown[] }[]) => ({ consents: lists.flatMap(list => list.consents) });
const reading = (signal: string, day: string, value: number, extra: Record<string, unknown> = {}) => ({ signal, day, value, start_at: null, end_at: null, timezone: 'Asia/Kolkata', method: null, ...extra });
const series = {
  access: 'granted', read_at: '2026-10-13T06:00:00.000Z',
  sources: [
    { source: 'apple', consent_epoch: 3, samples: [
      reading('sleep_duration', '2026-10-12', 412, { method: 'asleep_duration', start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:45:00Z' }),
      reading('sleep_duration', '2026-10-12', 480, { method: 'time_in_bed', start_at: '2026-10-11T17:00:00Z', end_at: '2026-10-12T01:00:00Z' }),
      reading('sleep_duration', '2026-10-11', 390, { start_at: '2026-10-10T18:00:00Z', end_at: '2026-10-11T00:30:00Z' }),
      reading('overnight_hrv', '2026-10-12', 52.5, { method: 'sdnn', start_at: '2026-10-11T20:00:00Z', end_at: '2026-10-11T23:00:00Z' }),
      reading('overnight_hrv', '2026-10-11', 48, { method: 'sdnn', start_at: '2026-10-10T20:00:00Z', end_at: '2026-10-10T23:00:00Z' }),
      reading('overnight_hrv', '2026-10-12', 30, { method: 'rmssd', start_at: '2026-10-11T20:00:00Z', end_at: '2026-10-11T23:00:00Z' }),
      reading('heart_rate_window', '2026-10-12', 62, { start_at: '2026-10-12T03:00:00Z', end_at: '2026-10-12T04:00:00Z' }),
      reading('heart_rate_window', '2026-10-12', 70, { start_at: '2026-10-12T04:00:00Z', end_at: '2026-10-12T05:00:00Z' }),
      reading('heart_rate_window', '2026-10-12', 78, { start_at: '2026-10-12T05:00:00Z', end_at: '2026-10-12T06:00:00Z' }),
      reading('movement_duration', '2026-10-12', 10, { start_at: '2026-10-12T03:00:00Z', end_at: '2026-10-12T04:00:00Z' }),
      reading('movement_duration', '2026-10-12', 25, { start_at: '2026-10-12T05:00:00Z', end_at: '2026-10-12T06:00:00Z' }),
      reading('resting_heart_rate', '2026-10-11', 54),
    ] },
    { source: 'samsung', consent_epoch: 3, samples: [reading('sleep_duration', '2026-10-12', 300, { method: 'asleep_duration', start_at: '2026-10-11T18:00:00Z', end_at: '2026-10-11T23:00:00Z' })] },
  ],
};

const fake = (answers: { consent?: unknown; series?: unknown | ((payload: string) => unknown) }) => {
  const calls: { fn: string; message: string; args: Record<string, string | number> }[] = [];
  const call = async (fn: string, message: string, args: Record<string, string | number>) => {
    calls.push({ fn, message, args });
    if (fn === 'health_consent_list') { if (answers.consent instanceof Error) throw answers.consent; return answers.consent ?? consent('granted', 'granted'); }
    if (fn === 'health_series_read') { if (answers.series instanceof Error) throw answers.series; return typeof answers.series === 'function' ? answers.series(String(args['p_payload'])) : answers.series ?? series; }
    throw new Error(`unexpected rpc ${fn}`);
  };
  return { calls, handler: getHealthHandler(healthReadBook(call, 'do-x'), clock), wearOn: getHealthHandler(healthReadBook(call, 'do-x'), clock, { wearHrv: true }) };
};
const ctx = {} as never;

describe('get_health and the night\'s RMSSD from Waldo\'s watch app', () => {
  const watch = {
    access: 'granted', read_at: '2026-10-13T06:00:00.000Z',
    sources: [{ source: 'health_connect', consent_epoch: 3, samples: [
      reading('sleep_duration', '2026-10-12', 412, { method: 'asleep_duration', start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:45:00Z', samsung_writer: true }),
      reading('overnight_hrv', '2026-10-12', 41.5, { method: 'rmssd', start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:45:00Z', waldo_wear: true }),
    ] }],
  };
  const args = { signals: ['hrv' as const], from: '2026-10-11', to: '2026-10-12', aggregation: 'daily' as const };
  it('leaves it out with the switch off, as every score does', async () => {
    const { handler } = fake({ consent: consent('granted', 'granted', 'health_connect'), series: watch });
    expect(JSON.stringify(await handler.handle(args, ctx))).not.toContain('41.5');
  });
  it('shows it with the switch on, labelled RMSSD', async () => {
    const { wearOn } = fake({ consent: consent('granted', 'granted', 'health_connect'), series: watch });
    const result = await wearOn.handle(args, ctx);
    expect(result.ok && 'signals' in result.data && result.data.signals[0]).toMatchObject({ signal: 'hrv', source: 'health_connect', method: 'rmssd', days: [{ day: '2026-10-11', value: null }, { day: '2026-10-12', value: 41.5 }] });
  });
});

// The watch app's all-day readings ride the Health Connect batch beside the phone's own hours, each under its own id, so the
// read can hold two readings of one hour: the watch's (marked waldo_wear) and the phone's. They are one group each.
describe('get_health and the all-day readings from Waldo\'s watch app', () => {
  const at = (hour: number) => ({ start_at: `2026-10-12T0${hour}:00:00Z`, end_at: `2026-10-12T0${hour + 1}:00:00Z` });
  const phone = [
    reading('steps_window', '2026-10-12', 400, at(3)), reading('steps_window', '2026-10-12', 600, at(4)),
    reading('heart_rate_window', '2026-10-12', 62, { ...at(3), min: 55, max: 80 }), reading('heart_rate_window', '2026-10-12', 70, { ...at(4), min: 60, max: 95 }),
    reading('resting_heart_rate', '2026-10-12', 56),
  ];
  const watch = [
    ...[450, 640, 300].map((value, i) => reading('steps_window', '2026-10-12', value, { ...at(3 + i), waldo_wear: true })),
    reading('heart_rate_window', '2026-10-12', 64, { ...at(3), min: 54, max: 82, waldo_wear: true }),
    reading('heart_rate_window', '2026-10-12', 71, { ...at(4), min: 58, max: 99, waldo_wear: true }),
    reading('heart_rate_window', '2026-10-12', 66, { ...at(5), min: 60, max: 74, waldo_wear: true }),
    reading('spo2', '2026-10-12', 96, { start_at: '2026-10-11T21:40:00Z', end_at: '2026-10-11T21:40:00Z', waldo_wear: true }),
    reading('overnight_hrv', '2026-10-12', 41.5, { method: 'rmssd', start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:45:00Z', waldo_wear: true }),
  ];
  const day = (samples: unknown[]) => ({ access: 'granted', read_at: '2026-10-13T06:00:00.000Z', sources: [{ source: 'health_connect', consent_epoch: 3, samples }] });
  const handlers = (samples: unknown[]) => {
    const book = healthReadBook(async (fn: string) => (fn === 'health_consent_list' ? consent('granted', 'granted', 'health_connect') : day(samples)), 'do-x');
    return { off: getHealthHandler(book, clock), allDay: getHealthHandler(book, clock, { wearAllDay: true }), both: getHealthHandler(book, clock, { wearHrv: true, wearAllDay: true }) };
  };
  const signals = (result: unknown) => {
    const parsed = getHealthResultSchema.parse((result as { data: unknown }).data);
    return 'signals' in parsed ? Object.fromEntries(parsed.signals.map(entry => [entry.signal, entry])) : {};
  };
  const daily = { signals: ['steps' as const, 'heart_rate' as const, 'spo2' as const, 'hrv' as const, 'resting_hr' as const], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' as const };

  it('off, reads only the phone\'s readings, as every score does, and says nothing of a watch', async () => {
    const read = signals(await handlers([...phone, ...watch]).off.handle(daily, ctx));
    expect(read.steps).toEqual({ signal: 'steps', unit: 'count', source: 'health_connect', method: null, days: [{ day: '2026-10-12', value: 1000 }] });
    expect(read.heart_rate).toEqual({ signal: 'heart_rate', unit: 'bpm', source: 'health_connect', method: null, days: [{ day: '2026-10-12', value: 66, min: 55, max: 95 }] });
    expect(read.resting_hr).toMatchObject({ days: [{ day: '2026-10-12', value: 56 }] });
    expect(read.spo2).toBeUndefined();
    expect(read.hrv).toBeUndefined();
    expect(JSON.stringify(read)).not.toContain('from_watch');
  });

  it('on, takes the watch\'s readings of a signal whole when they are the larger group, never adding an hour the phone also holds', async () => {
    const read = signals(await handlers([...phone, ...watch]).allDay.handle(daily, ctx));
    expect(read.steps).toEqual({ signal: 'steps', unit: 'count', source: 'health_connect', method: null, from_watch: true, days: [{ day: '2026-10-12', value: 1390 }] });
    expect(read.heart_rate).toEqual({ signal: 'heart_rate', unit: 'bpm', source: 'health_connect', method: null, from_watch: true, days: [{ day: '2026-10-12', value: 67, min: 54, max: 99 }] });
    expect(read.spo2).toMatchObject({ from_watch: true, days: [{ day: '2026-10-12', value: 96 }] });
    // A resting rate from each: one reading apiece, so the phone's stands.
    expect(read.resting_hr).toEqual({ signal: 'resting_hr', unit: 'bpm', source: 'health_connect', method: null, days: [{ day: '2026-10-12', value: 56 }] });
    // The night's RMSSD stays with the wear-HRV switch.
    expect(read.hrv).toBeUndefined();
    expect(signals(await handlers([...phone, ...watch]).both.handle(daily, ctx)).hrv).toMatchObject({ method: 'rmssd', from_watch: true, days: [{ day: '2026-10-12', value: 41.5 }] });
  });

  it('on, reads hours from one group too, with each hour\'s lowest and highest', async () => {
    const result = await handlers([...phone, ...watch]).allDay.handle({ signals: ['steps', 'heart_rate'], from: '2026-10-12', to: '2026-10-12', aggregation: 'hourly' }, ctx);
    const read = signals(result);
    expect(read.steps).toMatchObject({ from_watch: true, hours: [{ at: '2026-10-12T08:30', value: 450 }, { at: '2026-10-12T09:30', value: 640 }, { at: '2026-10-12T10:30', value: 300 }] });
    expect(read.heart_rate?.hours).toEqual([
      { at: '2026-10-12T08:30', value: 64, min: 54, max: 82 }, { at: '2026-10-12T09:30', value: 71, min: 58, max: 99 }, { at: '2026-10-12T10:30', value: 66, min: 60, max: 74 },
    ]);
  });

  it('on, keeps the phone\'s readings when the watch holds no more of a signal than the phone does', async () => {
    const read = signals(await handlers([...phone, ...watch.filter(r => !(r.signal === 'steps_window' && r.start_at === at(5).start_at))]).allDay.handle(daily, ctx));
    expect(read.steps).toEqual({ signal: 'steps', unit: 'count', source: 'health_connect', method: null, days: [{ day: '2026-10-12', value: 1000 }] });
  });

  it('gives heart rate a lowest or a highest only when every window that day or hour carries it', async () => {
    const read = signals(await handlers([phone[2], { ...phone[3], min: undefined }]).off.handle({ signals: ['heart_rate'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx));
    expect(read.heart_rate?.days).toEqual([{ day: '2026-10-12', value: 66, max: 95 }]);
    const hourly = signals(await handlers([phone[2], { ...phone[3], min: undefined }]).off.handle({ signals: ['heart_rate'], from: '2026-10-12', to: '2026-10-12', aggregation: 'hourly' }, ctx));
    expect(hourly.heart_rate?.hours).toEqual([{ at: '2026-10-12T08:30', value: 62, min: 55, max: 80 }, { at: '2026-10-12T09:30', value: 70, max: 95 }]);
  });

  // Health revision 23: the night the watch saw asleep rides the batch under the waking day's own sleep id, so the read holds
  // one night per day, the watch's only when the phone's store had none. It is an all-day reading: shown with the switch on.
  it('reads the night the watch saw asleep with the all-day switch on, and leaves it out with it off', async () => {
    const night = reading('sleep_duration', '2026-10-12', 458, { method: 'asleep_duration', start_at: '2026-10-11T20:29:00Z', end_at: '2026-10-12T04:07:00Z', waldo_wear: true });
    const args = { signals: ['sleep' as const], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' as const };
    expect(signals(await handlers([night]).allDay.handle(args, ctx)).sleep).toMatchObject({ source: 'health_connect', method: 'asleep', from_watch: true, days: [{ day: '2026-10-12', value: 458 }] });
    expect(signals(await handlers([night]).off.handle(args, ctx)).sleep).toBeUndefined();
  });

  it('tells the model heart rate carries its range, within the provider\'s description limit', () => {
    const { handler } = fake({});
    expect(handler.description).toContain('heart_rate carries its min and max');
    expect(handler.description.length).toBeLessThanOrEqual(1024);
  });
});

describe('get_health', () => {
  it('declares a turn-only output and serves owner turns', () => {
    const { handler } = fake({});
    expect(handler.turn_only_output).toBe(true);
    expect(handler.trigger_allowlist).toContain('user_message');
  });

  it('signs the consent list and the series read like the health plane does, over the exact payload text', async () => {
    const { calls, handler } = fake({});
    await handler.handle({ signals: ['hrv'], from: '2026-10-10', to: '2026-10-12', aggregation: 'daily' }, ctx);
    const payload = JSON.stringify({ from: '2026-10-10', to: '2026-10-12', signals: ['overnight_hrv'] });
    expect(calls).toEqual([
      { fn: 'health_consent_list', message: `health.consent_list.do-x.${md5Hex('{}')}`, args: { p_do_name: 'do-x', p_payload: '{}' } },
      { fn: 'health_series_read', message: `health.series_read.do-x.${md5Hex(payload)}`, args: { p_do_name: 'do-x', p_payload: payload } },
    ]);
  });

  it('gives daily HRV from one source and one method, labelled, with a null for a day without a reading', async () => {
    const { handler } = fake({});
    const result = await handler.handle({ signals: ['hrv'], from: '2026-10-10', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(result.ok && getHealthResultSchema.parse(result.data)).toEqual({
      state: 'available', timezone: 'Asia/Kolkata', from: '2026-10-10', to: '2026-10-12', read_at: '2026-10-13T06:00:00.000Z', freshness: 'fresh', coverage: 0.667,
      signals: [{ signal: 'hrv', unit: 'ms', source: 'apple', method: 'sdnn', days: [{ day: '2026-10-10', value: null }, { day: '2026-10-11', value: 48 }, { day: '2026-10-12', value: 52.5 }] }],
    });
  });

  it('counts only time asleep as sleep, and takes the source with the most readings', async () => {
    const { handler } = fake({});
    const result = await handler.handle({ signals: ['sleep'], from: '2026-10-11', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(result.ok && 'signals' in result.data && result.data.signals[0]).toEqual({ signal: 'sleep', unit: 'minutes', source: 'apple', method: 'asleep', days: [{ day: '2026-10-11', value: 390 }, { day: '2026-10-12', value: 412 }] });
  });

  it('summarises a day mean for heart rate and a day sum for movement', async () => {
    const { handler } = fake({});
    const result = await handler.handle({ signals: ['heart_rate', 'movement', 'resting_hr'], from: '2026-10-11', to: '2026-10-12', aggregation: 'summary' }, ctx);
    expect(result.ok && result.data.state === 'available' && result.data).toMatchObject({
      coverage: 0.5,
      signals: [
        { signal: 'heart_rate', unit: 'bpm', source: 'apple', method: null, summary: { mean: 70, min: 70, max: 70, days_with_value: 1 } },
        { signal: 'movement', unit: 'minutes', source: 'apple', method: null, summary: { mean: 35, min: 35, max: 35, days_with_value: 1 } },
        { signal: 'resting_hr', unit: 'bpm', source: 'apple', method: null, summary: { mean: 54, min: 54, max: 54, days_with_value: 1 } },
      ],
    });
  });

  it('reads nothing when a consent is withdrawn, and says so', async () => {
    const { calls, handler } = fake({ consent: consent('granted', 'withdrawn') });
    const result = await handler.handle({ signals: ['sleep'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(result).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_withdrawn' }, source_taint: null });
    expect(calls.map((call) => call.fn)).toEqual(['health_consent_list']);
  });

  it('names the other reasons: consent not granted, not linked, no readings, a failed read', async () => {
    const asked = { signals: ['sleep' as const], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' as const };
    const reason = async (answers: Parameters<typeof fake>[0]) => { const result = await fake(answers).handler.handle(asked, ctx); return result.ok ? result.data : result; };
    expect(await reason({ consent: consent('not_granted', 'granted') })).toMatchObject({ state: 'unavailable', reason: 'consent_required' });
    expect(await reason({ consent: { consents: [] } })).toMatchObject({ state: 'unavailable', reason: 'consent_required' });
    expect(await reason({ consent: { error: 'not_linked' } })).toMatchObject({ state: 'unavailable', reason: 'not_linked' });
    expect(await reason({ series: { error: 'not_linked' } })).toMatchObject({ state: 'unavailable', reason: 'not_linked' });
    expect(await reason({ series: { access: 'granted', read_at: '2026-10-13T06:00:00.000Z', sources: [] } })).toMatchObject({ state: 'unavailable', reason: 'no_readings' });
    expect(await reason({ series: new Error('router down') })).toMatchObject({ state: 'unavailable', reason: 'read_failed' });
    expect(await reason({ consent: new Error('router down') })).toMatchObject({ state: 'unavailable', reason: 'read_failed' });
    expect(await reason({ series: { access: 'granted' } })).toMatchObject({ state: 'unavailable', reason: 'read_failed' });
  });

  // Each reason needs a different reply (retry once, try a wider range, or answer without readings), so each says its own.
  it('gives each unavailable reason its own next step', async () => {
    const asked = { signals: ['sleep' as const], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' as const };
    const next = async (answers: Parameters<typeof fake>[0]) => { const result = await fake(answers).handler.handle(asked, ctx); return result.ok && result.data.state === 'unavailable' ? result.data.next : undefined; };
    const steps = await Promise.all([
      next({ consent: consent('not_granted', 'granted') }), next({ consent: consent('granted', 'withdrawn') }), next({ consent: { error: 'not_linked' } }),
      next({ series: { access: 'granted', read_at: '2026-10-13T06:00:00.000Z', sources: [] } }), next({ series: new Error('router down') }),
    ]);
    expect(steps.every((step) => typeof step === 'string' && step.length > 0)).toBe(true);
    expect(new Set(steps).size).toBe(5);
  });

  it('reads only the sources whose own purposes are both granted, whatever their epochs say', async () => {
    // Apple withdrew model use at its epoch 2; Samsung granted both at its epoch 3. Apple has more readings, and none of them may be used.
    const mixed = both(consent('granted', 'withdrawn', 'apple', 2), consent('granted', 'granted', 'samsung', 3));
    const result = await fake({ consent: mixed }).handler.handle({ signals: ['sleep'], from: '2026-10-11', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(result.ok && 'signals' in result.data && result.data.signals[0]).toEqual({ signal: 'sleep', unit: 'minutes', source: 'samsung', method: 'asleep', days: [{ day: '2026-10-11', value: null }, { day: '2026-10-12', value: 300 }] });
    // The other way round: Apple's withdrawal at a higher epoch does not hide Samsung's live consent.
    const later = both(consent('withdrawn', 'withdrawn', 'apple', 4), consent('granted', 'granted', 'samsung', 1));
    const live = await fake({ consent: later }).handler.handle({ signals: ['sleep'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(live.ok && 'signals' in live.data && live.data.signals[0]?.source).toBe('samsung');
    // Storage granted but model use never asked on the only source: not withdrawn, not granted.
    const asked = await fake({ consent: consent('granted', 'not_granted') }).handler.handle({ signals: ['sleep'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(asked).toMatchObject({ ok: true, data: { state: 'unavailable', reason: 'consent_required' }, source_taint: null });
  });

  it('summarises a signal with no reading in the range as nulls, never as zeros', async () => {
    const result = await fake({}).handler.handle({ signals: ['heart_rate', 'resting_hr'], from: '2026-10-12', to: '2026-10-12', aggregation: 'summary' }, ctx);
    expect(result.ok && 'signals' in result.data && result.data.signals.map(signal => signal.summary)).toEqual([
      { mean: 70, min: 70, max: 70, days_with_value: 1 },
      { mean: null, min: null, max: null, days_with_value: 0 },
    ]);
  });

  it('refuses a range that ends after today in the owner\'s zone, before any read', async () => {
    const { calls, handler } = fake({});
    const result = await handler.handle({ signals: ['sleep'], from: '2026-10-13', to: '2026-10-14', aggregation: 'daily' }, ctx);
    expect(result).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(calls).toEqual([]);
  });

  it('ages the result from the newest reading it used', async () => {
    const old = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [reading('resting_heart_rate', '2026-10-05', 55)] }] };
    const result = await fake({ series: old }).handler.handle({ signals: ['resting_hr'], from: '2026-10-05', to: '2026-10-05', aggregation: 'daily' }, ctx);
    expect(result.ok && 'signals' in result.data && result.data.freshness).toBe('expired');
  });

  // A read at its row cap returns the newest rows, so the oldest day of that source may hold only part of its windows.
  it('never reports the possibly partial oldest day of a truncated read as a whole day', async () => {
    const step = (day: string, hour: number, value: number) => reading('steps_window', day, value, { start_at: `${day}T${String(hour).padStart(2, '0')}:00:00Z`, end_at: `${day}T${String(hour + 1).padStart(2, '0')}:00:00Z` });
    const capped = { ...series, sources: [
      { source: 'apple', consent_epoch: 3, truncated: true, samples: [step('2026-10-10', 15, 40), step('2026-10-11', 3, 100), step('2026-10-11', 4, 200), step('2026-10-12', 3, 300)] },
    ] };
    const ask = (aggregation: 'daily' | 'summary') => fake({ series: capped }).handler.handle({ signals: ['steps'], from: '2026-10-10', to: '2026-10-12', aggregation }, ctx);
    const daily = await ask('daily');
    expect(daily.ok && 'signals' in daily.data && daily.data.signals[0]?.days).toEqual([{ day: '2026-10-10', value: null }, { day: '2026-10-11', value: 300 }, { day: '2026-10-12', value: 300 }]);
    const summary = await ask('summary');
    expect(summary.ok && 'signals' in summary.data && summary.data.signals[0]?.summary).toEqual({ mean: 300, min: 300, max: 300, days_with_value: 2 });

    const whole = { ...capped, sources: capped.sources.map(source => ({ ...source, truncated: false })) };
    const full = await fake({ series: whole }).handler.handle({ signals: ['steps'], from: '2026-10-10', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(full.ok && 'signals' in full.data && full.data.signals[0]?.days?.[0]).toEqual({ day: '2026-10-10', value: 40 });
  });

  describe('Watch signals', () => {
    const night = (day: string, value: number, stages: Record<string, number> | null, start: string, end: string) =>
      reading('sleep_duration', day, value, { method: 'asleep_duration', start_at: start, end_at: end, ...(stages ? { stages } : {}) });
    const watch = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [
      night('2026-10-12', 430, { light: 200, deep: 70, rem: 90, unspecified: 70, awake: 22 }, '2026-10-11T17:30:00Z', '2026-10-12T00:50:00Z'),
      reading('sleep_efficiency', '2026-10-12', 0.91, { start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:50:00Z' }),
      reading('respiratory_rate', '2026-10-12', 14, { start_at: '2026-10-11T20:00:00Z', end_at: '2026-10-11T20:00:00Z' }),
      reading('respiratory_rate', '2026-10-12', 15, { start_at: '2026-10-11T22:00:00Z', end_at: '2026-10-11T22:00:00Z' }),
      reading('spo2', '2026-10-12', 96, { start_at: '2026-10-11T21:00:00Z', end_at: '2026-10-11T21:00:00Z' }),
      reading('wrist_temperature', '2026-10-12', 34.3, { method: 'absolute', start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:50:00Z' }),
      reading('wrist_temperature', '2026-10-11', 34.1, { method: 'absolute', start_at: '2026-10-10T17:30:00Z', end_at: '2026-10-11T00:50:00Z' }),
      reading('wrist_temperature', '2026-10-12', -0.2, { method: 'baseline_delta', start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T00:50:00Z' }),
      reading('walking_heart_rate_average', '2026-10-12', 101, { start_at: '2026-10-12T00:00:00Z', end_at: '2026-10-12T12:00:00Z' }),
      reading('heart_rate_recovery', '2026-10-12', 20, { start_at: '2026-10-12T03:00:00Z', end_at: '2026-10-12T03:01:00Z' }),
      reading('heart_rate_recovery', '2026-10-12', 26, { start_at: '2026-10-12T09:00:00Z', end_at: '2026-10-12T09:01:00Z' }),
      reading('vo2_max', '2026-10-12', 41.5, { start_at: '2026-10-12T03:00:00Z', end_at: '2026-10-12T03:30:00Z' }),
      reading('steps_window', '2026-10-12', 1200, { start_at: '2026-10-12T03:30:00Z', end_at: '2026-10-12T04:30:00Z' }),
      reading('steps_window', '2026-10-12', 800, { start_at: '2026-10-12T04:30:00Z', end_at: '2026-10-12T05:30:00Z' }),
      reading('active_energy_window', '2026-10-12', 40.5, { start_at: '2026-10-12T03:30:00Z', end_at: '2026-10-12T04:30:00Z' }),
      reading('active_energy_window', '2026-10-12', 60, { start_at: '2026-10-12T04:30:00Z', end_at: '2026-10-12T05:30:00Z' }),
      reading('mindful_duration', '2026-10-12', 10, { start_at: '2026-10-12T02:00:00Z', end_at: '2026-10-12T02:10:00Z' }),
      reading('mindful_duration', '2026-10-12', 5, { start_at: '2026-10-12T14:00:00Z', end_at: '2026-10-12T14:05:00Z' }),
    ] }] };
    const one = async (signals: string[]) => {
      const { calls, handler } = fake({ series: watch });
      const result = await handler.handle({ signals: signals as never, from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
      return { calls, signals: result.ok && 'signals' in result.data ? getHealthResultSchema.parse(result.data).state === 'available' && result.data.signals : null };
    };
    const value = (entry: { days?: readonly { value: number | null }[] }) => entry.days?.[0]?.value;

    it('reads the night\'s stage minutes from its time-asleep reading, and asks the plane for that reading', async () => {
      const { calls, signals } = await one(['sleep_light', 'sleep_deep', 'sleep_rem', 'sleep_awake']);
      expect(signals && signals.map(entry => [entry.signal, entry.unit, entry.method, value(entry)])).toEqual([
        ['sleep_light', 'minutes', null, 200], ['sleep_deep', 'minutes', null, 70], ['sleep_rem', 'minutes', null, 90], ['sleep_awake', 'minutes', null, 22],
      ]);
      expect(JSON.parse(String(calls[1]!.args.p_payload)).signals).toEqual(['sleep_duration']);
    });
    it('keeps a staged night\'s stages when the same source and day also has an unstaged reading: only a day\'s sums need every entry', async () => {
      const mixed = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [
        night('2026-10-12', 430, { light: 200, deep: 70, rem: 90, unspecified: 70, awake: 22 }, '2026-10-11T17:30:00Z', '2026-10-12T00:50:00Z'),
        night('2026-10-12', 25, null, '2026-10-12T08:00:00Z', '2026-10-12T08:25:00Z'),
      ] }] };
      const { handler } = fake({ series: mixed });
      const result = await handler.handle({ signals: ['sleep_deep'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
      expect(result.ok && 'signals' in result.data && result.data.signals.map(entry => [entry.signal, value(entry)])).toEqual([['sleep_deep', 70]]);
    });
    it('gives the night\'s means, a day\'s sums and the day\'s newest single readings in their own units', async () => {
      const { signals } = await one(['sleep_efficiency', 'respiratory_rate', 'spo2', 'walking_hr', 'hr_recovery', 'vo2_max', 'steps', 'active_energy', 'mindful']);
      expect(signals && signals.map(entry => [entry.signal, entry.unit, value(entry)])).toEqual([
        ['sleep_efficiency', 'ratio', 0.91], ['respiratory_rate', 'breaths_per_minute', 14.5], ['spo2', 'percent', 96], ['walking_hr', 'bpm', 101], ['hr_recovery', 'bpm', 23],
        ['vo2_max', 'ml_per_kg_min', 41.5], ['steps', 'count', 2000], ['active_energy', 'kcal', 101], ['mindful', 'minutes', 15],
      ]);
    });
    it('gives wrist temperature from one method, labelled, never blending an absolute night with a delta', async () => {
      const { signals } = await one(['wrist_temperature']);
      expect(signals && signals.map(entry => [entry.unit, entry.method, value(entry)])).toEqual([['celsius', 'absolute', 34.3]]);
    });
    it('takes every signal in one call', async () => {
      const every = ['sleep', 'sleep_midpoint', 'hrv', 'resting_hr', 'heart_rate', 'movement', 'daylight', 'workouts', 'sleep_light', 'sleep_deep', 'sleep_rem', 'sleep_awake', 'sleep_efficiency', 'respiratory_rate', 'spo2', 'wrist_temperature', 'walking_hr', 'hr_recovery', 'vo2_max', 'steps', 'active_energy', 'mindful'];
      const { signals } = await one(every);
      expect(signals && signals.length).toBeGreaterThan(10);
    });
  });

  // Health contract revision 5: what a coach reads. Every value is synthetic.
  describe('coach reads', () => {
    const session = (day: string, minutes: number, activity: string, workout?: Record<string, unknown>, start = `${day}T01:00:00Z`) =>
      reading('workout', day, minutes, { activity, start_at: start, end_at: `${day}T02:00:00Z`, ...(workout ? { workout } : {}) });
    const full = { energy_kcal: 640, distance_m: 12400, elevation_gain_m: 85, avg_hr_bpm: 152, max_hr_bpm: 181,
      hr_zones: { basis: 'heart_rate_reserve', lower_bounds_bpm: [120, 136, 151, 166], seconds: [300, 900, 1500, 600, 180] },
      effort: { score: 7, method: 'rated' }, running: { power_w: 285, cadence_spm: 176 } };
    const coach = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [
      session('2026-10-12', 58, 'running', full),
      session('2026-10-12', 40, 'swimming', { distance_m: 2000, swimming: { strokes: 1480 } }, '2026-10-12T11:00:00Z'),
      session('2026-10-11', 30, 'walking'),
      session('2026-10-10', 45, 'cycling', { avg_hr_bpm: 170, max_hr_bpm: 150, distance_m: 30000 }),
      reading('body_mass', '2026-10-12', 72.4, { start_at: '2026-10-12T01:30:00Z', end_at: '2026-10-12T01:30:00Z' }),
      reading('body_mass', '2026-10-11', 72.9, { start_at: '2026-10-11T01:30:00Z', end_at: '2026-10-11T01:30:00Z' }),
      reading('body_fat_percentage', '2026-10-12', 14.2, { start_at: '2026-10-12T01:30:00Z', end_at: '2026-10-12T01:30:00Z' }),
      reading('lean_body_mass', '2026-10-12', 61.9, { start_at: '2026-10-12T01:30:00Z', end_at: '2026-10-12T01:30:00Z' }),
      reading('stand_hour', '2026-10-12', 1, { start_at: '2026-10-12T03:30:00Z', end_at: '2026-10-12T04:30:00Z' }),
      reading('stand_hour', '2026-10-12', 0, { start_at: '2026-10-12T04:30:00Z', end_at: '2026-10-12T05:30:00Z' }),
      reading('stand_hour', '2026-10-12', 1, { start_at: '2026-10-12T05:30:00Z', end_at: '2026-10-12T06:30:00Z' }),
    ] }] };
    const ask = async (signals: string[], aggregation: 'daily' | 'summary' = 'daily', from = '2026-10-10') => {
      const { calls, handler } = fake({ series: coach });
      const result = await handler.handle({ signals: signals as never, from, to: '2026-10-12', aggregation }, ctx);
      if (!result.ok || !('signals' in result.data)) throw new Error(JSON.stringify(result));
      return { calls, data: getHealthResultSchema.parse(result.data) as Extract<ReturnType<typeof getHealthResultSchema.parse>, { signals: unknown }> };
    };

    it('lists each workout session with what the watch measured, oldest first, beside the daily minutes', async () => {
      const { data } = await ask(['workouts']);
      expect(data.signals.map(entry => entry.days?.map(day => day.value))).toEqual([[45, 30, 98]]);
      expect(data.sessions).toEqual([
        { day: '2026-10-10', activity: 'cycling', minutes: 45, distance_m: 30000 },
        { day: '2026-10-11', activity: 'walking', minutes: 30 },
        { day: '2026-10-12', activity: 'running', minutes: 58, energy_kcal: 640, distance_m: 12400, elevation_gain_m: 85, avg_hr_bpm: 152, max_hr_bpm: 181,
          zone_minutes: [5, 15, 25, 10, 3], effort: { score: 7, method: 'rated' }, running: { power_w: 285, cadence_spm: 176 } },
        { day: '2026-10-12', activity: 'swimming', minutes: 40, distance_m: 2000, swimming: { strokes: 1480 } },
      ]);
    });
    it('drops a session part that cannot be one session (an average above the maximum), never the session', async () => {
      const { data } = await ask(['workouts']);
      expect(data.sessions?.[0]).not.toHaveProperty('avg_hr_bpm');
      expect(data.sessions?.[0]).not.toHaveProperty('max_hr_bpm');
    });
    it('lists only the sessions of the days asked for, even when the read returns more', async () => {
      const { data } = await ask(['workouts'], 'daily', '2026-10-11');
      expect(data.sessions?.map(entry => [entry.day, entry.activity])).toEqual([['2026-10-11', 'walking'], ['2026-10-12', 'running'], ['2026-10-12', 'swimming']]);
    });
    it('keeps the newest sessions up to the cap, so a busy month still reads', async () => {
      const many = Array.from({ length: HEALTH_READ_MAX_SESSIONS + 1 }, (_, i) => {
        const day = `2026-10-1${i % 3}`;
        return session(day, 20, 'running', undefined, `${day}T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`);
      });
      const { handler } = fake({ series: { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: many }] } });
      const result = await handler.handle({ signals: ['workouts'], from: '2026-10-10', to: '2026-10-12', aggregation: 'daily' }, ctx);
      if (!result.ok || !('signals' in result.data)) throw new Error(JSON.stringify(result));
      const data = getHealthResultSchema.parse(result.data) as Extract<ReturnType<typeof getHealthResultSchema.parse>, { signals: unknown }>;
      // 34 sessions on the 10th, 34 on the 11th, 33 on the 12th: the one dropped is the oldest.
      expect(data.sessions).toHaveLength(HEALTH_READ_MAX_SESSIONS);
      expect(data.sessions?.filter(entry => entry.day === '2026-10-10')).toHaveLength(33);
      expect(data.sessions?.filter(entry => entry.day === '2026-10-12')).toHaveLength(33);
    });
    it('lists no sessions for a summary or when workouts were not asked', async () => {
      expect((await ask(['workouts'], 'summary')).data).not.toHaveProperty('sessions');
      expect((await ask(['body_mass'])).data).not.toHaveProperty('sessions');
    });
    it('gives body mass, body fat and lean mass as the day\'s newest reading, and stand hours as a day count', async () => {
      const { data, calls } = await ask(['body_mass', 'body_fat', 'lean_body_mass', 'stand_hours'], 'daily', '2026-10-12');
      expect(data.signals.map(entry => [entry.signal, entry.unit, entry.days?.[0]?.value])).toEqual([
        ['body_mass', 'kg', 72.4], ['body_fat', 'percent', 14.2], ['lean_body_mass', 'kg', 61.9], ['stand_hours', 'count', 2],
      ]);
      expect(JSON.parse(String(calls[1]!.args.p_payload)).signals).toEqual(['body_mass', 'body_fat_percentage', 'lean_body_mass', 'stand_hour']);
    });
  });
});

  // Health contract revision 22: kinds from the phone's health store, each with the fold its grain asks for.
  describe('revision 22 kinds', () => {
    const at = (h: number) => ({ start_at: `2026-10-12T0${h}:00:00Z`, end_at: `2026-10-12T0${h + 1}:00:00Z` });
    const more = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [
      reading('water_window', '2026-10-12', 300, at(3)), reading('water_window', '2026-10-12', 450, at(4)),
      reading('walking_speed_window', '2026-10-12', 1.2, at(3)), reading('walking_speed_window', '2026-10-12', 1.4, at(4)),
      reading('height', '2026-10-12', 1.78, at(3)),
      reading('body_mass_index', '2026-10-11', 24.5, at(3)), reading('body_mass_index', '2026-10-12', 24.1, at(4)),
      reading('blood_pressure', '2026-10-12', 128, { ...at(3), detail: { systolic_mmhg: 128, diastolic_mmhg: 82 } }),
      reading('blood_pressure', '2026-10-12', 118, { ...at(5), detail: { systolic_mmhg: 118, diastolic_mmhg: 76 } }),
      reading('state_of_mind', '2026-10-12', 0.4, { ...at(3), detail: { kind: 'daily_mood', labels: ['calm'] } }),
    ] }] };
    const ask = async (signals: string[], aggregation: 'daily' | 'summary' = 'daily') => {
      const { calls, handler } = fake({ series: more });
      const result = await handler.handle({ signals: signals as never, from: '2026-10-11', to: '2026-10-12', aggregation }, ctx);
      if (!result.ok || !('signals' in result.data)) throw new Error(JSON.stringify(result));
      return { calls, data: getHealthResultSchema.parse(result.data) as Extract<ReturnType<typeof getHealthResultSchema.parse>, { signals: unknown }> };
    };

    it('sums hourly totals, means hourly means and takes the newest of a single reading, each in its unit', async () => {
      const { data, calls } = await ask(['water', 'walking_speed', 'height', 'body_mass_index']);
      const lastDay = (entry: { days?: readonly { value: number | null }[] }) => entry.days?.at(-1)?.value;
      expect(data.signals.map(entry => [entry.signal, entry.unit, lastDay(entry)])).toEqual([
        ['water', 'millilitres', 750], ['walking_speed', 'metres_per_second', 1.3], ['height', 'metres', 1.78], ['body_mass_index', 'kilograms_per_square_metre', 24.1],
      ]);
      expect(JSON.parse(String(calls[1]!.args.p_payload)).signals).toEqual(['water_window', 'walking_speed_window', 'height', 'body_mass_index']);
    });

    it('lists each blood pressure and mood record with its own keys, oldest first', async () => {
      const { data } = await ask(['blood_pressure', 'state_of_mind']);
      const [pressure, mood] = data.signals;
      expect(pressure?.records?.map(record => [record.day, record.value, record.detail])).toEqual([
        ['2026-10-12', 128, { systolic_mmhg: 128, diastolic_mmhg: 82 }], ['2026-10-12', 118, { systolic_mmhg: 118, diastolic_mmhg: 76 }],
      ]);
      expect(mood?.records?.[0]?.detail).toEqual({ kind: 'daily_mood', labels: ['calm'] });
    });

    it('gives a summary no records', async () => {
      const { data } = await ask(['blood_pressure'], 'summary');
      expect(data.signals[0]?.records).toBeUndefined();
    });
  });

describe('get_health at a finer grain than a day', () => {
  it('gives each hour of a signal read by the hour, by its local start', async () => {
    const { handler } = fake({});
    const result = await handler.handle({ signals: ['heart_rate', 'movement'], from: '2026-10-12', to: '2026-10-12', aggregation: 'hourly' }, ctx);
    expect(result.ok && getHealthResultSchema.parse(result.data).state === 'available' && 'signals' in result.data && result.data.signals).toEqual([
      { signal: 'heart_rate', unit: 'bpm', source: 'apple', method: null, hours: [{ at: '2026-10-12T08:30', value: 62 }, { at: '2026-10-12T09:30', value: 70 }, { at: '2026-10-12T10:30', value: 78 }] },
      { signal: 'movement', unit: 'minutes', source: 'apple', method: null, hours: [{ at: '2026-10-12T08:30', value: 10 }, { at: '2026-10-12T10:30', value: 25 }] },
    ]);
  });

  it('gives each night of a signal read once a night, with when it began and ended: for sleep, asleep and awake', async () => {
    const { handler } = fake({});
    const result = await handler.handle({ signals: ['sleep'], from: '2026-10-11', to: '2026-10-12', aggregation: 'nightly' }, ctx);
    expect(result.ok && getHealthResultSchema.parse(result.data).state === 'available' && 'signals' in result.data && result.data.signals).toEqual([
      { signal: 'sleep', unit: 'minutes', source: 'apple', method: 'asleep', nights: [
        { day: '2026-10-11', from: '2026-10-10T23:30', to: '2026-10-11T06:00', value: 390 },
        { day: '2026-10-12', from: '2026-10-11T23:00', to: '2026-10-12T06:15', value: 412 },
      ] },
    ]);
  });

  it('refuses a signal of another grain, or an hourly read longer than two days, and says what it takes', async () => {
    const { handler, calls } = fake({});
    const nightlySteps = await handler.handle({ signals: ['sleep', 'steps'], from: '2026-10-11', to: '2026-10-12', aggregation: 'nightly' }, ctx);
    expect(nightlySteps).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(!nightlySteps.ok && nightlySteps.error).toMatch(/nightly reads only sleep, sleep_midpoint, hrv, .*; not steps$/);
    expect(await handler.handle({ signals: ['sleep'], from: '2026-10-12', to: '2026-10-12', aggregation: 'hourly' }, ctx)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(await handler.handle({ signals: ['steps'], from: '2026-10-10', to: '2026-10-12', aggregation: 'hourly' }, ctx)).toEqual({ ok: false, code: 'invalid_args', error: 'hourly reads at most 2 days' });
    expect(calls).toEqual([]);
  });
});

describe('get_health daytime heart rate variability', () => {
  const hour = (h: number, value: number, method: string) => reading('hrv_window', '2026-10-12', value, { method, start_at: `2026-10-12T0${h}:00:00Z`, end_at: `2026-10-12T0${h + 1}:00:00Z` });
  it('gives the day\'s mean of the hourly readings, one method, apart from the overnight reading, and asks for hrv_window', async () => {
    const hours = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [hour(3, 40, 'sdnn'), hour(4, 45, 'sdnn'), hour(5, 30, 'rmssd'), ...series.sources[0]!.samples] }] };
    const { calls, handler } = fake({ series: hours });
    const result = await handler.handle({ signals: ['daytime_hrv'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(result.ok && 'signals' in result.data && result.data.signals).toEqual([
      { signal: 'daytime_hrv', unit: 'ms', source: 'apple', method: 'sdnn', days: [{ day: '2026-10-12', value: 42.5 }] },
    ]);
    expect(JSON.parse(String(calls[1]!.args.p_payload)).signals).toEqual(['hrv_window', 'sleep_duration']);
  });
  it('leaves out every hour whose middle falls while the owner was asleep, by any consented source\'s time asleep, in the day and the hours', async () => {
    const at = (start: string, value: number) => reading('hrv_window', '2026-10-12', value, { method: 'sdnn', start_at: start, end_at: new Date(Date.parse(start) + 3_600_000).toISOString() });
    const nap = reading('sleep_duration', '2026-10-12', 80, { method: 'asleep_duration', start_at: '2026-10-12T08:00:00Z', end_at: '2026-10-12T09:20:00Z' });
    const hours = { ...series, sources: [
      { source: 'apple', consent_epoch: 3, samples: [hour(3, 40, 'sdnn'), hour(4, 45, 'sdnn'), at('2026-10-11T20:00:00Z', 90), at('2026-10-12T00:15:00Z', 80), at('2026-10-12T08:00:00Z', 70), ...series.sources[0]!.samples] },
      { source: 'samsung', consent_epoch: 3, samples: [nap] },
    ] };
    const { handler } = fake({ series: hours, consent: both(consent('granted', 'granted'), consent('granted', 'granted', 'samsung')) });
    const daily = await handler.handle({ signals: ['daytime_hrv'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(daily.ok && 'signals' in daily.data && daily.data.signals[0]!.days).toEqual([{ day: '2026-10-12', value: 42.5 }]);
    const hourly = await handler.handle({ signals: ['daytime_hrv'], from: '2026-10-12', to: '2026-10-12', aggregation: 'hourly' }, ctx);
    expect(hourly.ok && 'signals' in hourly.data && hourly.data.signals[0]!.hours?.map(entry => entry.value)).toEqual([40, 45]);
    const unshared = fake({ series: hours });
    const apple = await unshared.handler.handle({ signals: ['daytime_hrv'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(apple.ok && 'signals' in apple.data && apple.data.signals[0]!.days).toEqual([{ day: '2026-10-12', value: 51.7 }]);
  });
  it('keeps an hour beside time in bed that was not time asleep', async () => {
    const lying = reading('hrv_window', '2026-10-12', 50, { method: 'sdnn', start_at: '2026-10-12T00:30:00Z', end_at: '2026-10-12T01:30:00Z' });
    const hours = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [hour(3, 40, 'sdnn'), lying, ...series.sources[0]!.samples] }] };
    const { handler } = fake({ series: hours });
    const daily = await handler.handle({ signals: ['daytime_hrv'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(daily.ok && 'signals' in daily.data && daily.data.signals[0]!.days).toEqual([{ day: '2026-10-12', value: 45 }]);
  });
});

describe('get_health food from the owner\'s app', () => {
  const food = (id: number, kcal: number, macros: Record<string, number>) => reading('nutrition', '2026-10-12', kcal, {
    start_at: `2026-10-12T0${id}:00:00Z`, end_at: `2026-10-12T0${id}:00:00Z`, nutrition: { meal: 'lunch', ...macros } });
  it('sums the day\'s food energy and its macros, from the one source, and asks for nutrition', async () => {
    const meals = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [
      food(1, 612.4, { protein_g: 38.5, carbohydrate_g: 64, fat_g: 21.2 }), food(2, 410, { protein_g: 22, carbohydrate_g: 30, fat_g: 9 }),
    ] }] };
    const { calls, handler } = fake({ series: meals });
    const result = await handler.handle({ signals: ['food_energy', 'protein', 'carbs', 'fat'], from: '2026-10-12', to: '2026-10-12', aggregation: 'daily' }, ctx);
    if (!result.ok || !('signals' in result.data)) throw new Error(JSON.stringify(result));
    expect(getHealthResultSchema.parse(result.data).state).toBe('available');
    expect(result.data.signals.map(entry => [entry.signal, entry.unit, entry.days?.[0]?.value])).toEqual([
      ['food_energy', 'kcal', 1022], ['protein', 'g', 61], ['carbs', 'g', 94], ['fat', 'g', 30],
    ]);
    expect(JSON.parse(String(calls[1]!.args.p_payload)).signals).toEqual(['nutrition']);
  });

  it('gives a macro for a day only when every entry that day carries it, so a day total is never a partial one', async () => {
    const day = (date: string, id: number, kcal: number, macros: Record<string, number>) => reading('nutrition', date, kcal, {
      start_at: `${date}T0${id}:00:00Z`, end_at: `${date}T0${id}:00:00Z`, nutrition: { meal: 'lunch', ...macros } });
    const meals = { ...series, sources: [{ source: 'apple', consent_epoch: 3, samples: [
      day('2026-10-11', 1, 500, { protein_g: 30, carbohydrate_g: 50, fat_g: 10 }), day('2026-10-11', 2, 400, { protein_g: 20, carbohydrate_g: 40, fat_g: 15 }),
      day('2026-10-12', 1, 612, { protein_g: 38.5, carbohydrate_g: 64, fat_g: 21.2 }), day('2026-10-12', 2, 410, { protein_g: 22 }),
    ] }] };
    const { handler } = fake({ series: meals });
    const result = await handler.handle({ signals: ['food_energy', 'protein', 'carbs', 'fat'], from: '2026-10-11', to: '2026-10-12', aggregation: 'daily' }, ctx);
    if (!result.ok || !('signals' in result.data)) throw new Error(JSON.stringify(result));
    const { signals } = result.data;
    const valueOn = (signal: string, date: string) => signals.find(entry => entry.signal === signal)?.days?.find(d => d.day === date)?.value ?? null;
    expect(['food_energy', 'protein', 'carbs', 'fat'].map(signal => [signal, valueOn(signal, '2026-10-11'), valueOn(signal, '2026-10-12')])).toEqual([
      ['food_energy', 900, 1022], ['protein', 50, 61], ['carbs', 90, null], ['fat', 25, null],
    ]);
  });
});
// Health revision 24: WHOOP's own measures, read as WHOOP stated them, beside Apple Health holding WHOOP's copy of the night.
describe('get_health: WHOOP', () => {
  const night = { start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T01:15:00Z' };
  const totals = { method: 'provider_totals', light: 220, deep: 100, rem: 110, awake: 30, no_data: 0, in_bed: 460, sleep_cycles: 4, disturbances: 9 };
  const whoop = {
    access: 'granted', read_at: '2026-10-13T06:00:00.000Z',
    sources: [
      { source: 'apple', consent_epoch: 3, samples: [
        reading('sleep_duration', '2026-10-12', 431, { method: 'asleep_duration', whoop_writer: true, ...night }),
        reading('sleep_duration', '2026-10-11', 402, { method: 'asleep_duration', whoop_writer: true, start_at: '2026-10-10T17:30:00Z', end_at: '2026-10-11T00:15:00Z' }),
        reading('sleep_duration', '2026-10-10', 398, { method: 'asleep_duration', whoop_writer: true, start_at: '2026-10-09T17:30:00Z', end_at: '2026-10-10T00:15:00Z' }),
      ] },
      { source: 'whoop', consent_epoch: 1, samples: [
        reading('sleep_duration', '2026-10-12', 430, { method: 'asleep_duration', stage_totals: totals, ...night }),
        reading('provider_recovery', '2026-10-12', 61, { method: 'whoop', provider: { calibrating: true }, ...night }),
        reading('provider_recovery', '2026-10-11', 48, { method: 'whoop', provider: { calibrating: false }, start_at: '2026-10-10T17:30:00Z', end_at: '2026-10-11T00:15:00Z' }),
        reading('provider_sleep_need', '2026-10-12', 490, { method: 'whoop', provider: { baseline_minutes: 450, debt_minutes: 35, strain_minutes: 20, nap_minutes: -15 }, ...night }),
        reading('provider_day_strain', '2026-10-12', 11.37, { method: 'whoop', provider: { open: false, energy_kcal: 2_310.5, avg_hr_bpm: 74, max_hr_bpm: 168, step_count: 9_412 }, start_at: '2026-10-11T17:30:00Z', end_at: '2026-10-12T17:20:00Z' }),
        reading('nap', '2026-10-12', 28, { method: 'asleep_duration', start_at: '2026-10-12T08:00:00Z', end_at: '2026-10-12T08:30:00Z' }),
        reading('workout', '2026-10-12', 50, { activity: 'running', start_at: '2026-10-12T11:00:00Z', end_at: '2026-10-12T11:50:00Z',
          workout: { energy_kcal: 400.1, avg_hr_bpm: 141, max_hr_bpm: 172, strain: { value: 9.4, method: 'whoop' }, percent_recorded: 96.5, hr_zones: { basis: 'provider', lower_bounds_bpm: null, seconds: [300, 900, 1200, 480, 120] } } }),
      ] },
    ],
  };
  const both6 = both(consent('granted', 'granted'), consent('granted', 'granted', 'whoop', 1));
  const read = async (signals: string[], aggregation = 'daily') => {
    const { handler } = fake({ consent: both6, series: whoop });
    const out = await handler.handle({ signals, from: '2026-10-10', to: '2026-10-12', aggregation } as never, ctx);
    if (!out.ok) throw new Error(out.error);
    expect(getHealthResultSchema.safeParse(out.data).success).toBe(true);
    return out.data as Extract<typeof out.data, { signals: unknown }>;
  };
  it('reads WHOOP\'s recovery by day with whether WHOOP is still calibrating for the newest night', async () => {
    const data = await read(['whoop_recovery']);
    expect(data.signals[0]).toMatchObject({ signal: 'whoop_recovery', source: 'whoop', unit: 'percent', calibrating: true, days: [{ day: '2026-10-10', value: null }, { day: '2026-10-11', value: 48 }, { day: '2026-10-12', value: 61 }] });
  });
  it('reads the need, its debt part and day strain', async () => {
    const data = await read(['whoop_sleep_need', 'whoop_sleep_debt', 'whoop_strain']);
    expect(data.signals.map(s => [s.signal, s.unit, s.days?.at(-1)?.value])).toEqual([['whoop_sleep_need', 'minutes', 490], ['whoop_sleep_debt', 'minutes', 35], ['whoop_strain', 'strain', 11.37]]);
    expect(data.signals.find(s => s.signal === 'whoop_strain')).not.toHaveProperty('calibrating');
  });
  it('reads the rest of the need and the day\'s steps, energy and heart rate WHOOP gave with its strain', async () => {
    const data = await read(['whoop_sleep_baseline', 'whoop_sleep_need_strain', 'whoop_sleep_need_naps', 'whoop_steps', 'whoop_energy', 'whoop_day_avg_hr', 'whoop_day_max_hr']);
    expect(data.signals.map(s => [s.signal, s.unit, s.days?.at(-1)?.value])).toEqual([['whoop_sleep_baseline', 'minutes', 450], ['whoop_sleep_need_strain', 'minutes', 20],
      ['whoop_sleep_need_naps', 'minutes', -15], ['whoop_steps', 'count', 9_412], ['whoop_energy', 'kcal', 2_310.5], ['whoop_day_avg_hr', 'bpm', 74], ['whoop_day_max_hr', 'bpm', 168]]);
  });
  it('reads a WHOOP night\'s time in bed, cycles, disturbances and stage minutes from its totals, never its awake time as waking in the night', async () => {
    const data = await read(['time_in_bed', 'sleep_cycles', 'sleep_disturbances', 'sleep_deep', 'sleep_awake']);
    expect(Object.fromEntries(data.signals.map(s => [s.signal, s.days?.at(-1)?.value]))).toEqual({ time_in_bed: 460, sleep_cycles: 4, sleep_disturbances: 9, sleep_deep: 100 });
  });
  it('reads sleep from the WHOOP API, not from Apple Health\'s copy of it, though the copy has more nights; the copy\'s other nights stay', async () => {
    const data = await read(['sleep']);
    expect(data.signals[0]).toMatchObject({ source: 'apple', days: [{ day: '2026-10-10', value: 398 }, { day: '2026-10-11', value: 402 }, { day: '2026-10-12', value: null }] });
  });
  it('reads naps apart from the night, and a WHOOP workout with its strain and zone minutes', async () => {
    const data = await read(['naps', 'workouts']);
    expect(data.signals.find(s => s.signal === 'naps')!.days?.at(-1)?.value).toBe(28);
    expect(data.sessions).toEqual([{ day: '2026-10-12', activity: 'running', minutes: 50, energy_kcal: 400.1, avg_hr_bpm: 141, max_hr_bpm: 172, strain: 9.4, percent_recorded: 96.5, zone_minutes: [5, 15, 20, 8, 2] }]);
  });
  it('keeps Apple Health\'s copy of WHOOP\'s night when WHOOP itself is not readable by the model', async () => {
    const { handler } = fake({ consent: both(consent('granted', 'granted'), consent('granted', 'withdrawn', 'whoop', 1)), series: whoop });
    const out = await handler.handle({ signals: ['sleep'], from: '2026-10-10', to: '2026-10-12', aggregation: 'daily' }, ctx);
    expect(out.ok && 'signals' in out.data && out.data.signals[0]).toMatchObject({ source: 'apple', days: [{ day: '2026-10-10', value: 398 }, { day: '2026-10-11', value: 402 }, { day: '2026-10-12', value: 431 }] });
  });
  it('keeps the tool description inside the model contract\'s limit', () => {
    expect(fake({}).handler.description.length).toBeLessThanOrEqual(1_024);
  });
});
