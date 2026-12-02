import { describe, expect, it } from 'vitest';
import { APP_SERVED_REVISIONS } from './contract-history';
import * as ingest from './health-ingest';
import {
  HEALTH_PROVIDER_REVISION_V1, HEALTH_SELF_REPORT_CONSENT_VERSION_V1, HEALTH_SELF_REPORT_REVISION_V1, healthConsentGrantV1Schema, healthConsentListAtRevisionV1,
  healthConsentListV1Schema, healthConsentStateV1Schema, healthConsentVersionV1, isHealthProviderSourceV1, isHealthUploadSourceV1,
} from './health-ingest';

// Health revision 16: 'app', the owner's own word in the app (the feel tap), is a health source with its own storage and model
// grants on the one consent screen. It has no device or provider behind it, so it never arrives through ingest, and a build
// below revision 16 is shown none of its rows.
describe('the app source: consent at revision 16', () => {
  const grant = { request_id: 'health-consent-app1', source: 'app', purpose: 'storage_compute', version: HEALTH_SELF_REPORT_CONSENT_VERSION_V1, expected_epoch: 0, age_attested_18_plus: true };

  it('takes both grants on its own copy, the next copy number, and no other copy', () => {
    expect([HEALTH_SELF_REPORT_REVISION_V1, HEALTH_SELF_REPORT_CONSENT_VERSION_V1, healthConsentVersionV1('app')]).toEqual([16, 5, 5]);
    for (const purpose of ['storage_compute', 'model_processing']) expect(healthConsentGrantV1Schema.safeParse({ ...grant, purpose }).success, purpose).toBe(true);
    for (const version of [2, 4, 6]) expect(healthConsentGrantV1Schema.safeParse({ ...grant, version }).success, String(version)).toBe(false);
    expect(healthConsentGrantV1Schema.safeParse({ ...grant, source: 'apple' }).success).toBe(false);
    const row = { consent_class: 'health_processing', source: 'app', purpose: 'storage_compute', version: 5, status: 'granted', epoch: 1, granted_at: '2026-11-30T09:00:00.000Z', withdrawn_at: null, deletion_state: 'not_required' };
    expect(healthConsentStateV1Schema.safeParse(row).success).toBe(true);
    expect(healthConsentStateV1Schema.safeParse({ ...row, version: 2 }).success).toBe(false);
  });

  it('is neither an upload source nor a provider', () => {
    expect([isHealthUploadSourceV1('apple'), isHealthUploadSourceV1('samsung'), isHealthUploadSourceV1('health_connect')]).toEqual([true, true, true]);
    expect([isHealthUploadSourceV1('app'), isHealthUploadSourceV1('whoop'), isHealthProviderSourceV1('app')]).toEqual([false, false, false]);
  });

  it('shows a build below revision 16 none of its rows, and a build below 2 no provider rows either', () => {
    const rows = [{ source: 'app', purpose: 'storage_compute' }, { source: 'apple', purpose: 'storage_compute' }, { source: 'whoop', purpose: 'storage_compute' }];
    expect(healthConsentListAtRevisionV1(rows, 1)).toEqual([rows[1]]);
    expect(healthConsentListAtRevisionV1(rows, HEALTH_PROVIDER_REVISION_V1)).toEqual([rows[1], rows[2]]);
    expect(healthConsentListAtRevisionV1(rows, 15)).toEqual([rows[1], rows[2]]);
    expect(healthConsentListAtRevisionV1(rows, 16)).toEqual(rows);
    // Five sources, two purposes each.
    const all = ['apple', 'samsung', 'health_connect', 'whoop', 'app'].flatMap(source => ['storage_compute', 'model_processing'].map(purpose => ({ consent_class: 'health_processing', source, purpose, version: healthConsentVersionV1(source as 'app'), status: 'not_granted', epoch: 0, granted_at: null, withdrawn_at: null, deletion_state: 'not_required' })));
    expect(healthConsentListV1Schema.safeParse({ consents: all }).success).toBe(true);
  });

  it('is the health revision this backend serves: the highest any health revision constant defines', () => {
    const defined = Object.entries(ingest).filter(([name, value]) => /^HEALTH_[A-Z_]*REVISION_V1$/.test(name) && typeof value === 'number') as [string, number][];
    expect(defined.length).toBeGreaterThan(10);
    for (const [name, value] of defined) expect(APP_SERVED_REVISIONS['health'], name).toBeGreaterThanOrEqual(value);
    expect(APP_SERVED_REVISIONS['health']).toBe(ingest.HEALTH_CONTRACT_REVISION_V1);
    expect(APP_SERVED_REVISIONS['health']).toBe(21);
  });
});
