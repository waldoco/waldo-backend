import { z } from 'zod';
import { appJsonWireBytes } from './core';

// Phone contacts and location sharing (rebuild decisions 8 and 22): the app sends, the backend stores and reads. Each source
// has its own consent, asked in its own onboarding step (use, retention, on/off, delete), apart from health and screen time.
//
// - Purposes: storage_compute (keep what the phone sent) and model_processing (let Waldo read it). Model use needs both.
//   The server owns status and epoch; an unknown state reads as not granted.
// - Withdrawing storage_compute deletes everything stored for that source. Withdrawing model_processing only stops reads.
// - Contacts: name, phone numbers, emails, organisation and the app's stable contact id. No photo, note, address or birthday.
//   Kept while consent stands; a contact the phone removes is removed. They feed the People map as evidence, never as
//   instructions, and a contact never grants anyone authority.
// - Location: named places and coarse points the owner chose to share, kept 30 days (proposed), each with its accuracy.
//   No continuous trace is accepted: at most one plain point per 5 minutes per device (place events may be closer). Coordinates reach the model only through
//   a read tool in the owner's own turn; inbox facts carry the place name only.
// - Egress: the owner's model context and their own read-back. Never logs, memory dumps or third parties.
// - Every request is idempotent on request_id.
// - Health is not in this ledger: its storage and model-use consents are the health plane's (app/health-ingest.ts).

export const PHONE_CONTEXT_CONSENT_VERSION_V1 = 1;
export const PHONE_CONTEXT_SOURCES_V1 = ['contacts', 'location'] as const;
export const CONSENT_SOURCES_V1 = PHONE_CONTEXT_SOURCES_V1;
export const CONTACTS_UPLOAD_MAX_V1 = 500;
export const LOCATION_UPLOAD_MAX_V1 = 288;
export const LOCATION_RETENTION_DAYS_V1 = 30;

const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,96}$/);
const epoch = z.int().min(0).max(999_999_999);
const instant = z.iso.datetime();
const deviceId = z.string().regex(/^[A-Za-z0-9_-]{8,96}$/);

export const phoneContextSourceV1Schema = z.enum(PHONE_CONTEXT_SOURCES_V1);
export const phoneContextPurposeV1Schema = z.enum(['storage_compute', 'model_processing']);
export const consentSourceV1Schema = z.enum(CONSENT_SOURCES_V1);

export const phoneContextConsentV1Schema = z.strictObject({
  source: consentSourceV1Schema,
  purpose: phoneContextPurposeV1Schema,
  version: z.int().positive(),
  status: z.enum(['not_granted', 'granted', 'withdrawn']),
  epoch,
  granted_at: instant.nullable(),
  withdrawn_at: instant.nullable(),
});
export const phoneContextConsentListV1Schema = z.strictObject({ consents: z.array(phoneContextConsentV1Schema).max(4) });
export const phoneContextConsentChangeV1Schema = z.strictObject({
  request_id: requestId, source: consentSourceV1Schema, purpose: phoneContextPurposeV1Schema,
  action: z.enum(['grant', 'withdraw']), version: z.literal(PHONE_CONTEXT_CONSENT_VERSION_V1), expected_epoch: epoch,
});

export const phoneContactV1Schema = z.strictObject({
  contact_ref: z.string().min(1).max(200),
  display_name: z.string().min(1).max(200),
  phones: z.array(z.string().regex(/^\+?[0-9 ()-]{3,32}$/)).max(10),
  emails: z.array(z.email().max(320)).max(10),
  organisation: z.string().max(200).optional(),
});
// A full upload replaces the stored set (contacts not listed are removed); a delta adds, updates and removes by contact_ref.
export const contactsUploadV1Schema = z.strictObject({
  request_id: requestId, device_id: deviceId, consent_epoch: epoch,
  mode: z.enum(['full', 'delta']),
  upserts: z.array(phoneContactV1Schema).max(CONTACTS_UPLOAD_MAX_V1),
  removed: z.array(z.string().min(1).max(200)).max(CONTACTS_UPLOAD_MAX_V1),
}).refine(body => body.mode === 'delta' || body.removed.length === 0, { error: 'a full upload lists no removals', path: ['removed'] });

// Revision 2 (phone_context). Contacts live in the owner's own store, beside their calendar, under the contacts consent.
// - label: the owner's own name for the person, as their phone holds it (a nickname, or a relation such as "Mum" from the
//   contact's related names), never a phone or email type label ("mobile", "work").
// - A full book may span pages. Each page is its own request, idempotent on request_id; the pages of one snapshot share
//   snapshot_id and count up from 0, and the stored book is replaced once the final page and every page before it have
//   landed, in any order. Until then the old book stays readable. A full replace covers only the sending device's
//   contacts. A delta is one request, unpaged.
// - A page is bounded by its count and by its bytes on the wire: the app splits by both.
// - Storage and reads: the book is kept in the owner's object while storage consent stands; withdrawing storage deletes the
//   book, any pending pages and the contact facts it wrote, in one write. Model use lets Waldo read it (search, the person
//   view, the run inventory). A stored contact's addresses count as a known sender while storage stands, with model use on
//   or off; a contact the phone removes stops counting.
// - Egress: never in the backend's own log lines or trace hops. The model-text capture the staging trace project keeps for
//   opted-in testers holds whatever contact details a run put in front of the model, as it holds any model text; production
//   never captures model text.
export const PHONE_CONTEXT_REVISION_V2 = 2;
export const CONTACTS_PAGE_MAX_V2 = CONTACTS_UPLOAD_MAX_V1;
export const CONTACTS_PAGE_MAX_BYTES_V2 = 262_144;
export const CONTACTS_SNAPSHOT_MAX_PAGES_V2 = 200;

export const phoneContactV2Schema = phoneContactV1Schema.extend({ label: z.string().min(1).max(100).optional() });
export const contactsPageV2Schema = z.strictObject({
  snapshot_id: requestId,
  index: z.int().min(0).max(CONTACTS_SNAPSHOT_MAX_PAGES_V2 - 1),
  final: z.boolean(),
});
export const contactsUploadV2Schema = z.strictObject({
  request_id: requestId, device_id: deviceId, consent_epoch: epoch,
  mode: z.enum(['full', 'delta']),
  page: contactsPageV2Schema.optional(),
  upserts: z.array(phoneContactV2Schema).max(CONTACTS_PAGE_MAX_V2),
  removed: z.array(z.string().min(1).max(200)).max(CONTACTS_PAGE_MAX_V2),
}).refine(body => body.mode === 'delta' || body.removed.length === 0, { error: 'a full upload lists no removals', path: ['removed'] })
  .refine(body => body.mode === 'full' || body.page === undefined, { error: 'only a full upload is paged', path: ['page'] })
  .refine(body => appJsonWireBytes(body) <= CONTACTS_PAGE_MAX_BYTES_V2, { error: 'a page is at most 256 KiB on the wire', path: ['upserts'] });
export const contactsUploadResultV2Schema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('stored'), stored: z.int().min(0), removed: z.int().min(0), duplicate: z.boolean(),
    snapshot: z.strictObject({ snapshot_id: requestId, pages_received: z.int().min(1).max(CONTACTS_SNAPSHOT_MAX_PAGES_V2), complete: z.boolean() }).optional() }),
  z.strictObject({ status: z.literal('refused'), reason: z.enum(['consent_required', 'consent_withdrawn', 'stale_epoch', 'invalid_request', 'snapshot_conflict']) }),
]);

export const locationPointV1Schema = z.strictObject({
  at: instant,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy_m: z.number().positive().max(100_000),
  place: z.string().max(200).optional(),
  change: z.enum(['arrived', 'left', 'travel_started', 'travel_ended', 'point']),
});
export const locationUploadV1Schema = z.strictObject({
  request_id: requestId, device_id: deviceId, consent_epoch: epoch,
  points: z.array(locationPointV1Schema).min(1).max(LOCATION_UPLOAD_MAX_V1),
}).refine(body => body.points.every((point, i) => i === 0 || Date.parse(point.at) >= Date.parse(body.points[i - 1]!.at)), { error: 'points are oldest first', path: ['points'] })
  // Plain points are sparse (no continuous trace); arrivals, departures and travel edges may follow each other closely.
  .refine(body => { const plain = body.points.filter(point => point.change === 'point'); return plain.every((point, i) => i === 0 || Date.parse(point.at) - Date.parse(plain[i - 1]!.at) >= 300_000); }, { error: 'plain points at least five minutes apart', path: ['points'] });

export const phoneContextUploadResultV1Schema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('stored'), stored: z.int().min(0), removed: z.int().min(0), duplicate: z.boolean() }),
  z.strictObject({ status: z.literal('refused'), reason: z.enum(['consent_required', 'consent_withdrawn', 'stale_epoch', 'invalid_request']) }),
]);

export type PhoneContactV1 = z.infer<typeof phoneContactV1Schema>;
export type ContactsUploadV1 = z.infer<typeof contactsUploadV1Schema>;
export type LocationUploadV1 = z.infer<typeof locationUploadV1Schema>;
export type PhoneContextUploadResultV1 = z.infer<typeof phoneContextUploadResultV1Schema>;
export type PhoneContactV2 = z.infer<typeof phoneContactV2Schema>;
export type ContactsUploadV2 = z.infer<typeof contactsUploadV2Schema>;
export type ContactsUploadResultV2 = z.infer<typeof contactsUploadResultV2Schema>;
