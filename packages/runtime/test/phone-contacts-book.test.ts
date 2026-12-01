import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { ContactsUploadV2, PhoneContactV2 } from '../../contracts/src/app/contacts-location';
import { contactFactsForgetStore, PHONE_CONTACTS_DO_PATH, phoneContactRef, phoneContactsBook, phoneContactsRequest } from '../src/channels/phone-contacts';
import { inboxStore } from '../src/inbox/store';

// Synthetic contacts: made-up names, numbers and addresses.
const NOW = Date.parse('2026-11-30T10:00:00Z');
const PHONE = 'device-android-0001';
const OTHER = 'device-iphone-00002';
const ana: PhoneContactV2 = { contact_ref: '11', display_name: 'Ana Fixture', label: 'Mum', phones: ['+91 98000 00001'], emails: ['Ana@Example.test'] };
const raj: PhoneContactV2 = { contact_ref: '12', display_name: 'Raj Fixture', phones: ['+91 98000 00002'], emails: [] };
const zed: PhoneContactV2 = { contact_ref: '13', display_name: 'Zed Fixture', phones: [], emails: ['zed@example.test'], organisation: 'Acme Fixture' };
let n = 0;
const rid = () => `req-${(n += 1).toString().padStart(8, '0')}`;
const upload = (over: Partial<ContactsUploadV2> = {}): ContactsUploadV2 => ({ request_id: rid(), device_id: PHONE, consent_epoch: 1, mode: 'full', upserts: [ana, raj], removed: [], ...over });

const inBook = <T>(work: (book: ReturnType<typeof phoneContactsBook>, inbox: ReturnType<typeof inboxStore>, sql: SqlStorage, bars: Set<string>) => T) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`phone-contacts-${n += 1}`)), (_i, state) => {
    const inbox = inboxStore(state.storage.sql, () => NOW);
    const bars = new Set<string>();
    const book = phoneContactsBook(state.storage.sql, { now: () => NOW, barred: text => [...bars].some(bar => text.toLowerCase().includes(bar)), inbox });
    return work(book, inbox, state.storage.sql, bars);
  });
const grant = (book: ReturnType<typeof phoneContactsBook>, model = true) => {
  expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'storage_compute', action: 'grant', expected_epoch: 0 }, 'g1')).toMatchObject({ status: 'granted', epoch: 1 });
  if (model) expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'model_processing', action: 'grant', expected_epoch: 0 }, 'g2')).toMatchObject({ status: 'granted', epoch: 1 });
};
const kinds = (inbox: ReturnType<typeof inboxStore>) => inbox.listSince(0, 200).facts.map(fact => fact.body && (fact.body.kind === 'onboarding' ? `onboarding:${fact.body.event}` : `${fact.body.kind}:${(fact.body as { change: string }).change}`));

describe('the phone contacts book', () => {
  it('refuses an upload without storage consent, or at a stale epoch, and model use needs storage first', async () => {
    await inBook(book => {
      expect(book.upload(upload(), 'd')).toEqual({ status: 'refused', reason: 'consent_required' });
      expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'model_processing', action: 'grant', expected_epoch: 0 }, 'x')).toEqual({ error: 'storage_consent_required' });
      grant(book);
      expect(book.upload(upload({ consent_epoch: 0 }), 'd')).toEqual({ status: 'refused', reason: 'stale_epoch' });
      expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'storage_compute', action: 'grant', expected_epoch: 0 }, 'y')).toEqual({ error: 'stale_epoch' });
    });
  });

  it('stores a first full book as a baseline: an onboarding page and finished fact with counts, no contact facts', async () => {
    await inBook((book, inbox) => {
      grant(book);
      expect(book.upload(upload(), 'd1')).toMatchObject({ status: 'stored', stored: 2, removed: 0, duplicate: false });
      expect(kinds(inbox)).toEqual(['onboarding:page', 'onboarding:finished']);
      expect(inbox.listSince(0, 200).facts.map(fact => (fact.body as { count?: number }).count)).toEqual([2, 2]);
      expect(book.count()).toBe(2);
    });
  });

  it('answers a replay from its receipt and refuses the same request id with other content', async () => {
    await inBook((book, inbox) => {
      grant(book);
      const body = upload();
      expect(book.upload(body, 'same')).toMatchObject({ duplicate: false });
      expect(book.upload(body, 'same')).toMatchObject({ status: 'stored', duplicate: true });
      expect(book.upload({ ...body, upserts: [ana] }, 'other')).toEqual({ status: 'refused', reason: 'invalid_request' });
      expect(kinds(inbox)).toEqual(['onboarding:page', 'onboarding:finished']);
    });
  });

  it('lands a paged book only once every page has arrived, in any order, keeping the old book readable until then', async () => {
    await inBook((book, inbox) => {
      grant(book);
      const page = (index: number, final: boolean, upserts: PhoneContactV2[]) => upload({ page: { snapshot_id: 'snap-00000001', index, final }, upserts });
      expect(book.upload(page(2, true, [zed]), 'p2')).toMatchObject({ snapshot: { pages_received: 1, complete: false } });
      expect(book.count()).toBe(0);
      expect(book.upload(page(0, false, [ana]), 'p0')).toMatchObject({ snapshot: { pages_received: 2, complete: false } });
      expect(book.upload(page(1, false, [raj]), 'p1')).toMatchObject({ snapshot: { pages_received: 3, complete: true } });
      expect(book.count()).toBe(3);
      expect(kinds(inbox)).toEqual(['onboarding:page', 'onboarding:page', 'onboarding:page', 'onboarding:finished']);
      // The landed snapshot takes no more pages, and a page twice or past the final one is refused.
      expect(book.upload(page(3, false, []), 'p3')).toEqual({ status: 'refused', reason: 'snapshot_conflict' });
      const next = (index: number, final: boolean) => upload({ page: { snapshot_id: 'snap-00000002', index, final }, upserts: [] });
      expect(book.upload(next(1, true), 'q1')).toMatchObject({ status: 'stored' });
      expect(book.upload(next(1, false), 'q1b')).toEqual({ status: 'refused', reason: 'snapshot_conflict' });
      expect(book.upload(next(2, false), 'q2')).toEqual({ status: 'refused', reason: 'snapshot_conflict' });
    });
  });

  it('replaces only the sending phone\'s contacts, and a later book or a delta becomes contact facts', async () => {
    await inBook((book, inbox) => {
      grant(book);
      book.upload(upload(), 'a');
      book.upload(upload({ device_id: OTHER, upserts: [zed] }), 'b');
      expect(book.count()).toBe(3);
      const before = inbox.latest();
      book.upload(upload({ upserts: [{ ...ana, label: 'Amma' }] }), 'c');
      expect(book.count()).toBe(2);
      const later = inbox.listSince(before, 200).facts.map(fact => fact.body!);
      expect(later.map(body => `${body.kind}:${(body as { change?: string }).change ?? (body as { event?: string }).event}`)).toEqual(['onboarding:page', 'contact:updated', 'contact:removed']);
      expect(later[1]).toMatchObject({ contact_ref: phoneContactRef(PHONE, '11'), label: 'Amma', emails: ['ana@example.test'] });
      const delta = book.upload(upload({ mode: 'delta', upserts: [raj], removed: ['11', 'missing'] }), 'd');
      expect(delta).toMatchObject({ stored: 1, removed: 1 });
      expect(kinds(inbox).slice(-2)).toEqual(['contact:updated', 'contact:removed']);
    });
  });

  it('lists the whole book a page at a time with no query, and finds by name, label, organisation, address or number', async () => {
    await inBook(book => {
      grant(book);
      book.upload(upload({ upserts: [zed, raj, ana] }), 'a');
      const first = book.list({ limit: 2 });
      expect(first.contacts.map(contact => contact.name)).toEqual(['Ana Fixture', 'Raj Fixture']);
      expect(first).toMatchObject({ next: 2, total: 3 });
      expect(book.list({ limit: 2, cursor: first.next! })).toMatchObject({ contacts: [{ name: 'Zed Fixture', organisation: 'Acme Fixture' }], next: null });
      expect(book.list({ query: 'mum' }).contacts.map(contact => contact.name)).toEqual(['Ana Fixture']);
      expect(book.list({ query: 'acme' }).contacts.map(contact => contact.name)).toEqual(['Zed Fixture']);
      expect(book.list({ query: '98000 00002' }).contacts.map(contact => contact.name)).toEqual(['Raj Fixture']);
      expect(book.list({ query: 'ana@example' }).contacts.map(contact => contact.ref)).toEqual([phoneContactRef(PHONE, '11')]);
    });
  });

  it('hides every contact from every read the moment model use is withdrawn, and keeps them stored', async () => {
    await inBook((book, _inbox, sql) => {
      grant(book);
      book.upload(upload(), 'a');
      expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'model_processing', action: 'withdraw', expected_epoch: 1 }, 'w')).toMatchObject({ status: 'withdrawn' });
      expect(book.count()).toBeNull();
      expect(book.list()).toEqual({ contacts: [], next: null, total: 0 });
      expect(book.list({ query: 'ana' }).contacts).toEqual([]);
      expect(sql.exec('SELECT count(*) AS n FROM phone_contacts').one().n).toBe(2);
      expect(book.addresses().has('ana@example.test')).toBe(true);
    });
  });

  it('deletes the book, its pages, receipts, facts and their search index when storage is withdrawn', async () => {
    await inBook((book, inbox, sql) => {
      grant(book);
      book.upload(upload(), 'a');
      book.upload(upload({ page: { snapshot_id: 'snap-00000009', index: 0, final: false } }), 'b');
      book.upload(upload({ mode: 'delta', upserts: [zed] }), 'c');
      expect(inbox.latest()).toBeGreaterThan(0);
      expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'storage_compute', action: 'withdraw', expected_epoch: 1 }, 'w')).toMatchObject({ status: 'withdrawn', epoch: 2 });
      expect(book.consents().map(consent => consent.status)).toEqual(['withdrawn', 'withdrawn']);
      for (const table of ['phone_contacts', 'phone_contacts_pages', 'phone_contacts_snapshots', 'inbox_facts']) expect(sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n, table).toBe(0);
      // Only the withdrawal's own receipt is left: no upload's.
      expect(sql.exec("SELECT count(*) AS n FROM phone_contacts_requests WHERE response LIKE '%stored%'").one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM inbox_search WHERE text LIKE '%Fixture%'").one().n).toBe(0);
      expect(book.upload(upload({ consent_epoch: 2 }), 'z')).toEqual({ status: 'refused', reason: 'consent_withdrawn' });
      expect(book.addresses().size).toBe(0);
    });
  });

  it('the forget purge deletes contact facts that name a forgotten person, with their search rows, and keeps the rest', async () => {
    await inBook((book, inbox, sql) => {
      grant(book);
      book.upload(upload(), 'a');
      book.upload(upload({ mode: 'delta', upserts: [{ ...ana, label: 'Ma' }, zed] }), 'b');
      inbox.append({ dedupe_key: 'contact:google:people/9:v1', occurred_at: NOW, body: { kind: 'contact', origin: 'google', change: 'updated', contact_ref: 'people/9', display_name: 'Ana Fixture', emails: ['ana@example.test'] } });
      expect(contactFactsForgetStore(sql).run(['Ana Fixture', 'ana@example.test'])).toBe(0);
      const left = inbox.listSince(0, 200).facts.filter(fact => fact.body?.kind === 'contact').map(fact => (fact.body as { display_name: string }).display_name);
      expect(left).toEqual(['Zed Fixture']);
      expect(sql.exec("SELECT count(*) AS n FROM inbox_search WHERE text LIKE '%Ana%'").one().n).toBe(0);
      expect(contactFactsForgetStore(sql).run([])).toBe(0);
    });
  });

  it('keeps a person the owner had Waldo forget out of reads, facts and known addresses, even when the phone sends them again', async () => {
    await inBook((book, inbox, _sql, bars) => {
      grant(book);
      book.upload(upload(), 'a');
      bars.add('ana fixture');
      expect(book.list().contacts.map(contact => contact.name)).toEqual(['Raj Fixture']);
      expect(book.count()).toBe(1);
      expect(book.addresses().has('ana@example.test')).toBe(false);
      const before = inbox.latest();
      book.upload(upload({ mode: 'delta', upserts: [{ ...ana, label: 'Ma' }] }), 'b');
      expect(inbox.latest()).toBe(before);
      expect(book.list({ query: 'ma' }).contacts.map(contact => contact.name)).toEqual([]);
    });
  });

  it('stores with no inbox (the loop off)', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`phone-contacts-noinbox-${n += 1}`)), (_i, state) => {
      const book = phoneContactsBook(state.storage.sql, { now: () => NOW, barred: () => false });
      grant(book);
      expect(book.upload(upload(), 'a')).toMatchObject({ status: 'stored', stored: 2 });
      expect(book.count()).toBe(2);
    });
  });
});

describe('the owner object\'s contacts requests', () => {
  const post = (op: string, body: unknown) => new Request(`https://telegram-owner${PHONE_CONTACTS_DO_PATH}${op}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
  it('answers consents, consent changes and uploads in one transaction each, refusing what the contract does not hold', async () => {
    await inBook(async book => {
      let transactions = 0;
      const tx = <T>(work: () => T) => { transactions += 1; return work(); };
      const consents = await phoneContactsRequest(new Request(`https://telegram-owner${PHONE_CONTACTS_DO_PATH}consents`), book, tx);
      expect(await consents.json()).toMatchObject({ consents: [{ source: 'contacts', purpose: 'storage_compute', status: 'not_granted' }, { purpose: 'model_processing' }] });
      const grant = { request_id: 'req-90000001', source: 'contacts', purpose: 'storage_compute', action: 'grant', version: 1, expected_epoch: 0 };
      expect([(await phoneContactsRequest(post('consent', grant), book, tx)).status, transactions]).toEqual([200, 1]);
      expect((await phoneContactsRequest(post('consent', grant), book, tx)).status).toBe(200);
      expect((await phoneContactsRequest(post('consent', { ...grant, request_id: 'req-90000002' }), book, tx)).status).toBe(409);
      expect((await phoneContactsRequest(post('consent', { ...grant, source: 'location' }), book, tx)).status).toBe(400);
      expect((await phoneContactsRequest(post('contacts', upload()), book, tx)).status).toBe(200);
      expect((await phoneContactsRequest(post('contacts', upload({ consent_epoch: 7 })), book, tx)).status).toBe(409);
      expect((await phoneContactsRequest(post('contacts', '{not json'), book, tx)).status).toBe(400);
      expect((await phoneContactsRequest(post('contacts', { ...upload(), birthday: 'x' }), book, tx)).status).toBe(400);
      expect((await phoneContactsRequest(post('location', {}), book, tx)).status).toBe(404);
    });
  });
});
