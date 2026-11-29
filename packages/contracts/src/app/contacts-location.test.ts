import { describe, expect, it } from 'vitest';
import { contactsUploadV1Schema, locationUploadV1Schema, phoneContextConsentChangeV1Schema } from './contacts-location';

const base = { request_id: 'req-00000001', device_id: 'device-0001', consent_epoch: 1 };
describe('contacts and location contracts', () => {
  it('accepts a contacts delta and refuses extra fields or removals on a full upload', () => {
    const contact = { contact_ref: 'c1', display_name: 'Ana Test', phones: ['+1 555 0100'], emails: ['ana@example.com'] };
    expect(contactsUploadV1Schema.safeParse({ ...base, mode: 'delta', upserts: [contact], removed: ['c2'] }).success).toBe(true);
    expect(contactsUploadV1Schema.safeParse({ ...base, mode: 'full', upserts: [contact], removed: ['c2'] }).success).toBe(false);
    expect(contactsUploadV1Schema.safeParse({ ...base, mode: 'delta', upserts: [{ ...contact, birthday: '1990-01-01' }], removed: [] }).success).toBe(false);
  });

  it('accepts sparse location points and refuses a continuous trace', () => {
    const point = (at: string) => ({ at, latitude: 18.52, longitude: 73.85, accuracy_m: 50, change: 'point' as const });
    expect(locationUploadV1Schema.safeParse({ ...base, points: [point('2026-11-29T08:00:00Z'), point('2026-11-29T08:05:00Z')] }).success).toBe(true);
    expect(locationUploadV1Schema.safeParse({ ...base, points: [point('2026-11-29T08:00:00Z'), point('2026-11-29T08:01:00Z')] }).success).toBe(false);
    expect(locationUploadV1Schema.safeParse({ ...base, points: [] }).success).toBe(false);
    const edge = (at: string, change: 'arrived' | 'left' | 'travel_started') => ({ ...point(at), change });
    expect(locationUploadV1Schema.safeParse({ ...base, points: [edge('2026-11-29T08:00:00Z', 'arrived'), edge('2026-11-29T08:02:00Z', 'left'), edge('2026-11-29T08:02:30Z', 'travel_started')] }).success).toBe(true);
    expect(locationUploadV1Schema.safeParse({ ...base, points: [edge('2026-11-29T08:02:00Z', 'left'), edge('2026-11-29T08:00:00Z', 'arrived')] }).success).toBe(false);
  });

  it('consent changes name a source, a purpose and the expected epoch', () => {
    expect(phoneContextConsentChangeV1Schema.safeParse({ request_id: 'req-00000001', source: 'contacts', purpose: 'model_processing', action: 'grant', version: 1, expected_epoch: 0 }).success).toBe(true);
    expect(phoneContextConsentChangeV1Schema.safeParse({ request_id: 'req-00000001', source: 'calls', purpose: 'model_processing', action: 'grant', version: 1, expected_epoch: 0 }).success).toBe(false);
  });
});
