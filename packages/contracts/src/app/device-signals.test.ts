import { describe, expect, it } from 'vitest';
import { APP_CONTRACT_CHANGES, APP_SERVED_REVISIONS, appSyncHandshake } from './contract-history';
import { appDeviceTimezoneRequestV1Schema } from './core';
import {
  APP_DEVICE_CONTRACT_REVISION, APP_DEVICE_SCREENS_V1, appDeviceSignalRoutesV1, deviceAppOpenV1Schema, devicePowerV1Schema,
  deviceSignalErrorV1Schema, deviceSignalReceiptV1Schema, deviceSleepPlanV1Schema,
} from './device-signals';

const base = { request_id: 'req-00000001', device_id: '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b', observed_at: '2026-12-01T22:10:00+05:30' };

describe('device contract', () => {
  it('carries the phone locale on the time zone call, and refuses one that is not a language tag', () => {
    expect(appDeviceTimezoneRequestV1Schema.safeParse({ timezone: 'Asia/Kolkata', locale: 'en-IN' }).success).toBe(true);
    expect(appDeviceTimezoneRequestV1Schema.safeParse({ timezone: 'Asia/Kolkata' }).success).toBe(true);
    for (const locale of ['', 'english please', 'en_IN', 'x'.repeat(36), 'en-IN\n'])
      expect(appDeviceTimezoneRequestV1Schema.safeParse({ timezone: 'Asia/Kolkata', locale }).success, locale).toBe(false);
  });

  it('takes charging and unplugged, with the moment the phone saw it', () => {
    for (const state of ['charging', 'unplugged']) expect(devicePowerV1Schema.safeParse({ ...base, state }).success).toBe(true);
    expect(devicePowerV1Schema.safeParse({ ...base, state: 'full' }).success).toBe(false);
    expect(devicePowerV1Schema.safeParse({ ...base, state: 'charging', level: 80 }).success).toBe(false);
    expect(devicePowerV1Schema.safeParse({ ...base, state: 'charging', observed_at: '2026-12-01T22:10:00' }).success).toBe(false);
    expect(devicePowerV1Schema.safeParse({ ...base, request_id: 'short', state: 'charging' }).success).toBe(false);
  });

  it('takes an app open with a screen from the closed list only', () => {
    expect(deviceAppOpenV1Schema.safeParse(base).success).toBe(true);
    for (const screen of APP_DEVICE_SCREENS_V1) expect(deviceAppOpenV1Schema.safeParse({ ...base, screen }).success, screen).toBe(true);
    expect(deviceAppOpenV1Schema.safeParse({ ...base, screen: 'a note the owner typed' }).success).toBe(false);
  });

  it('takes the next alarm and the bedtime the owner set, each cleared with null, never anything else', () => {
    expect(deviceSleepPlanV1Schema.safeParse({ ...base, next_alarm_at: '2026-12-02T06:30:00+05:30', bedtime: { start: '23:00', end: '06:30' } }).success).toBe(true);
    expect(deviceSleepPlanV1Schema.safeParse({ ...base, next_alarm_at: null, bedtime: null }).success).toBe(true);
    expect(deviceSleepPlanV1Schema.safeParse({ ...base, next_alarm_at: null }).success).toBe(false);
    expect(deviceSleepPlanV1Schema.safeParse({ ...base, next_alarm_at: '2026-12-02T06:30:00', bedtime: null }).success).toBe(false);
    for (const bedtime of [{ start: '24:00', end: '06:30' }, { start: '23:00' }, { start: '23:00', end: '06:30', days: [1] }, { start: '23:00', end: '6:30' }])
      expect(deviceSleepPlanV1Schema.safeParse({ ...base, next_alarm_at: null, bedtime }).success, JSON.stringify(bedtime)).toBe(false);
  });

  it('answers with a receipt keyed on request_id, or a closed error', () => {
    expect(deviceSignalReceiptV1Schema.safeParse({ request_id: base.request_id, replayed: false, status: 'accepted' }).success).toBe(true);
    expect(deviceSignalReceiptV1Schema.safeParse({ request_id: base.request_id, replayed: true, status: 'coalesced' }).success).toBe(true);
    expect(deviceSignalReceiptV1Schema.safeParse({ request_id: base.request_id, replayed: false, status: 'dropped' }).success).toBe(false);
    expect(deviceSignalErrorV1Schema.safeParse({ error: 'health_consent_required' }).success).toBe(true);
    expect(deviceSignalErrorV1Schema.safeParse({ error: 'too_late' }).success).toBe(false);
  });

  it('bounds and keys every route, and is served as device 2 without asking an app to update', () => {
    for (const route of appDeviceSignalRoutesV1) {
      expect(route.authenticated).toBe(true);
      expect(route.idempotency_field).toBe('request_id');
      expect(route.max_request_bytes).toBeLessThanOrEqual(4_096);
    }
    expect(APP_SERVED_REVISIONS.device).toBe(APP_DEVICE_CONTRACT_REVISION);
    expect(APP_CONTRACT_CHANGES.device?.[1]).toBeTruthy();
    expect(APP_CONTRACT_CHANGES.device?.[2]).toContain('unlock');
    // A server that serves the contract names it; an app sends only when it is there. It never asks an app to update.
    // An app current on every other contract but without device on its header.
    const handshake = appSyncHandshake(Object.entries(APP_SERVED_REVISIONS).filter(([name]) => name !== 'device').map(([name, revision]) => `${name}=${revision}`).join(','), 0);
    // A build that never sent device reads it at 1: behind on the unlock, and not asked to update for it.
    expect(handshake.contracts.find(c => c.contract === 'device')).toMatchObject({ server: 2, state: 'behind', changes: [{ revision: 2, summary: expect.stringContaining('unlock') }] });
    expect(handshake.update_recommended).toBe(false);
  });
});
