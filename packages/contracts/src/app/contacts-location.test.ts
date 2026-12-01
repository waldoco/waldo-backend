import { describe, expect, it } from 'vitest';
import { CONTACTS_PAGE_MAX_BYTES_V2, contactsUploadResultV2Schema, contactsUploadV1Schema, contactsUploadV2Schema, locationUploadV1Schema, PHONE_CONTEXT_REVISION_V2, phoneContextConsentChangeV1Schema } from './contacts-location';
import { APP_CONTRACT_CHANGES, APP_SERVED_REVISIONS } from './contract-history';
import { appJsonWireBytes } from './core';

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

  // Revision 2: the owner's own name for a contact, and a full book sent in pages that land together.
  describe('contacts revision 2', () => {
    const contact = { contact_ref: 'c1', display_name: 'Ana Test', phones: ['+1 555 0100'], emails: ['ana@example.com'] };
    const page = (index: number, final: boolean) => ({ snapshot_id: 'snap-00000001', index, final });

    it('is served under phone_context with its change note', () => {
      expect(APP_SERVED_REVISIONS.phone_context).toBe(PHONE_CONTEXT_REVISION_V2);
      expect(APP_CONTRACT_CHANGES.phone_context?.[2]).toMatch(/label/);
    });

    it('takes the owner\'s label for a contact, bounded, and still takes a v1 body', () => {
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'delta', upserts: [{ ...contact, label: 'Mum' }], removed: [] }).success).toBe(true);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'delta', upserts: [{ ...contact, label: '' }], removed: [] }).success).toBe(false);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'delta', upserts: [{ ...contact, label: 'x'.repeat(101) }], removed: [] }).success).toBe(false);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', upserts: [contact], removed: [] }).success).toBe(true);
      expect(contactsUploadV1Schema.safeParse({ ...base, mode: 'delta', upserts: [{ ...contact, label: 'Mum' }], removed: [] }).success).toBe(false);
    });

    it('pages only a full snapshot, and bounds each page', () => {
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', page: page(0, false), upserts: [contact], removed: [] }).success).toBe(true);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', page: page(3, true), upserts: [], removed: [] }).success).toBe(true);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'delta', page: page(0, true), upserts: [contact], removed: [] }).success).toBe(false);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', page: page(-1, true), upserts: [], removed: [] }).success).toBe(false);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', page: page(200, true), upserts: [], removed: [] }).success).toBe(false);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', page: { ...page(0, true), snapshot_id: 'no' }, upserts: [], removed: [] }).success).toBe(false);
      expect(contactsUploadV2Schema.safeParse({ ...base, mode: 'full', page: page(0, true), upserts: [], removed: ['c2'] }).success).toBe(false);
    });

    // A page legal by count can still be too large for the route; the bound is on the wire bytes, so the app splits by both.
    it('refuses a page over the wire budget, however few contacts it holds', () => {
      const heavy = { ...contact, emails: Array.from({ length: 10 }, (_, i) => `${'a'.repeat(300)}${i}@example.com`) };
      const body = { ...base, mode: 'full' as const, page: page(0, true), upserts: Array.from({ length: 100 }, (_, i) => ({ ...heavy, contact_ref: `c${i}` })), removed: [] };
      expect(appJsonWireBytes(body)).toBeGreaterThan(CONTACTS_PAGE_MAX_BYTES_V2);
      expect(contactsUploadV2Schema.safeParse(body).success).toBe(false);
    });

    it('answers with the snapshot\'s progress', () => {
      expect(contactsUploadResultV2Schema.safeParse({ status: 'stored', stored: 1, removed: 0, duplicate: false, snapshot: { snapshot_id: 'snap-00000001', pages_received: 2, complete: false } }).success).toBe(true);
      expect(contactsUploadResultV2Schema.safeParse({ status: 'stored', stored: 1, removed: 0, duplicate: false }).success).toBe(true);
      expect(contactsUploadResultV2Schema.safeParse({ status: 'refused', reason: 'snapshot_conflict' }).success).toBe(true);
      expect(contactsUploadResultV2Schema.safeParse({ status: 'refused', reason: 'nope' }).success).toBe(false);
    });
  });
});
