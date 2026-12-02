import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_DEVICE_APP_OPEN_PATH, APP_DEVICE_POWER_PATH, APP_DEVICE_SLEEP_PLAN_PATH } from '../../contracts/src/app/device-signals';
import { deviceSignals, deviceSignalsRequest, phoneLocale, rememberPhoneLocale, type DeviceSignals } from '../src/channels/device-signals';
import { inboxStore } from '../src/inbox/store';

// Synthetic phone state: a made-up device, times and alarm.
const NOW = Date.parse('2026-12-01T16:40:00Z');
const DEVICE = '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b';
let n = 0;
const rid = () => `req-${(n += 1).toString().padStart(8, '0')}`;
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString().replace('Z', '+00:00');
type Ctx = Readonly<{ signals: DeviceSignals; facts: () => readonly { occurred_at: number; body: Record<string, unknown> }[]; post: (path: string, body: unknown) => Promise<Response>; health: { on: boolean }; kv: SyncKvStorage }>;
const inSignals = <T>(work: (ctx: Ctx) => Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`device-signals-${n += 1}`)), async (_i, state) => {
    const sql = state.storage.sql, inbox = inboxStore(sql, () => NOW), health = { on: true };
    const signals = deviceSignals(sql, { now: () => NOW, inbox: () => inbox, healthReadable: () => health.on });
    const post = (path: string, body: unknown) => deviceSignalsRequest(new Request(`https://telegram-owner${path}`, { method: 'POST', body: JSON.stringify(body) }), signals, w => state.storage.transactionSync(w));
    return work({ signals, health, post, kv: state.storage.kv, facts: () => inbox.listSince(0, 100).facts as never });
  });
afterEach(() => { vi.restoreAllMocks(); });

describe('device signals', () => {
  it('writes one device fact per power change, at the time the phone saw it, and answers a replay with the first receipt', async () => {
    await inSignals(async ({ post, facts }) => {
      const body = { request_id: rid(), device_id: DEVICE, state: 'charging', observed_at: at(-90) };
      const first = await post(APP_DEVICE_POWER_PATH, body);
      expect([first.status, await first.json()]).toEqual([200, { request_id: body.request_id, replayed: false, status: 'accepted' }]);
      expect(await (await post(APP_DEVICE_POWER_PATH, body)).json()).toEqual({ request_id: body.request_id, replayed: true, status: 'accepted' });
      const conflict = await post(APP_DEVICE_POWER_PATH, { ...body, state: 'unplugged' });
      expect([conflict.status, await conflict.json()]).toEqual([409, { error: 'idempotency_conflict' }]);
      expect(facts().map(f => [f.body.kind, f.body.event, f.body.device_id, f.occurred_at])).toEqual([['device', 'charging', DEVICE, NOW - 90 * 60_000]]);
    });
  });

  it('takes a reading however late it arrives; the fact carries its age', async () => {
    await inSignals(async ({ post, facts }) => {
      expect((await post(APP_DEVICE_POWER_PATH, { request_id: rid(), device_id: DEVICE, state: 'unplugged', observed_at: at(-60 * 30) })).status).toBe(200);
      expect(facts()[0]!.occurred_at).toBe(NOW - 30 * 3_600_000);
    });
  });

  it('coalesces app opens from one phone within five minutes into one fact, and keeps other phones apart', async () => {
    await inSignals(async ({ post, facts }) => {
      const open = (device: string, minutes: number, screen?: string) => post(APP_DEVICE_APP_OPEN_PATH, { request_id: rid(), device_id: device, observed_at: at(minutes), ...(screen ? { screen } : {}) });
      expect(await (await open(DEVICE, 0, 'home')).json()).toMatchObject({ status: 'accepted' });
      expect(await (await open(DEVICE, 4, 'chat')).json()).toMatchObject({ status: 'coalesced' });
      expect(await (await open('9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', 1)).json()).toMatchObject({ status: 'accepted' });
      expect(await (await open(DEVICE, 6)).json()).toMatchObject({ status: 'accepted' });
      expect(facts().map(f => [f.body.kind, f.body.screen ?? null])).toEqual([['app_open', 'home'], ['app_open', null], ['app_open', null]]);
    });
  });

  it('keeps the sleep plan per phone, overwritten, and writes a change fact with no times in it', async () => {
    await inSignals(async ({ post, facts, signals }) => {
      const plan = { request_id: rid(), device_id: DEVICE, observed_at: at(0), next_alarm_at: '2026-12-02T06:30:00+05:30', bedtime: { start: '23:00', end: '06:30' } };
      expect((await post(APP_DEVICE_SLEEP_PLAN_PATH, plan)).status).toBe(200);
      expect((await post(APP_DEVICE_SLEEP_PLAN_PATH, { ...plan, request_id: rid() })).status).toBe(200);
      expect((await post(APP_DEVICE_SLEEP_PLAN_PATH, { ...plan, request_id: rid(), next_alarm_at: null })).status).toBe(200);
      expect(signals.sleepPlans()).toEqual([{ device_id: DEVICE, next_alarm_at: null, bedtime: { start: '23:00', end: '06:30' }, observed_at: NOW }]);
      // One fact per change: the unchanged repeat writes none.
      expect(facts().map(f => f.body.event)).toEqual(['sleep_plan_changed', 'sleep_plan_changed']);
      expect(JSON.stringify(facts())).not.toMatch(/06:30|23:00/);
    });
  });

  it('refuses a sleep plan without health model use, hides one it holds from every read once that is off, and deletes it on withdrawal', async () => {
    await inSignals(async ({ post, signals, health, facts }) => {
      health.on = false;
      const refused = await post(APP_DEVICE_SLEEP_PLAN_PATH, { request_id: rid(), device_id: DEVICE, observed_at: at(0), next_alarm_at: null, bedtime: { start: '23:00', end: '06:30' } });
      expect([refused.status, await refused.json()]).toEqual([409, { error: 'health_consent_required' }]);
      expect(facts()).toEqual([]);
      health.on = true;
      await post(APP_DEVICE_SLEEP_PLAN_PATH, { request_id: rid(), device_id: DEVICE, observed_at: at(0), next_alarm_at: null, bedtime: { start: '23:00', end: '06:30' } });
      health.on = false;
      expect(signals.sleepPlans()).toEqual([]);
      signals.forgetSleepPlans();
      health.on = true;
      expect(signals.sleepPlans()).toEqual([]);
    });
  });

  it('refuses a body outside the contract and an unknown path', async () => {
    await inSignals(async ({ post }) => {
      expect((await post(APP_DEVICE_POWER_PATH, { request_id: rid(), device_id: DEVICE, state: 'full', observed_at: at(0) })).status).toBe(400);
      expect((await post(APP_DEVICE_APP_OPEN_PATH, { request_id: rid(), device_id: DEVICE, observed_at: at(0), screen: 'free text' })).status).toBe(400);
      expect((await post('/app/v1/device/battery', {})).status).toBe(404);
    });
  });

  it('keeps the phone locale, overwritten, and refuses one that is not a language tag', async () => {
    await inSignals(async ({ kv }) => {
      expect(phoneLocale(kv)).toBeNull();
      rememberPhoneLocale(kv, 'en-IN');
      rememberPhoneLocale(kv, 'hi-IN');
      expect(phoneLocale(kv)).toBe('hi-IN');
      rememberPhoneLocale(kv, 'not a tag');
      expect(phoneLocale(kv)).toBe('hi-IN');
    });
  });

  it('never puts the alarm, the bedtime or the locale in a log line', async () => {
    const written: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { written.push(args.map(String).join(' ')); });
    await inSignals(async ({ post, health, kv }) => {
      const plan = { request_id: rid(), device_id: DEVICE, observed_at: at(0), next_alarm_at: '2026-12-02T05:47:00+05:30', bedtime: { start: '22:53', end: '05:47' } };
      await post(APP_DEVICE_SLEEP_PLAN_PATH, plan);
      await post(APP_DEVICE_SLEEP_PLAN_PATH, { ...plan, bedtime: { start: '21:11', end: '05:47' } });
      health.on = false;
      await post(APP_DEVICE_SLEEP_PLAN_PATH, { ...plan, request_id: rid() });
      rememberPhoneLocale(kv, 'mr-IN');
    });
    expect(written.join('\n')).not.toMatch(/05:47|22:53|21:11|mr-IN/);
  });
});
