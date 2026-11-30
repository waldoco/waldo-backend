import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import {
  CONTACTS_SNAPSHOT_MAX_PAGES_V2, contactsUploadV2Schema, PHONE_CONTEXT_CONSENT_VERSION_V1, phoneContextConsentChangeV1Schema,
  type ContactsUploadResultV2, type ContactsUploadV2, type PhoneContactV2,
} from '../../../contracts/src/app/contacts-location';
import { onboardingFact } from '../inbox/onboarding';
import type { InboxPort } from '../inbox/store';
import { md5Hex } from './md5';

// The owner's phone address book (PHONE_CONTEXT), held in the owner's object as Waldo's source data, beside the phone
// calendar: the contacts consent and its epochs, the contacts each phone sent, pages of a full book still arriving, and
// request receipts. Contract: app/contacts-location.ts, revision 2. The book is not the life model: People entries are
// written by the brain alone, which may link one to a contact here by its ref.
// - Withdrawing storage deletes the book, its pages, its receipts and its inbox facts in the same write; withdrawing model
//   use hides every contact from every read at once and keeps them stored.
// - A person the owner had Waldo forget stays hidden here (by name, label or address), so a phone that still holds them
//   does not bring them back.
// - A first full book (and a page of one) becomes onboarding facts with counts; a later change to a contact becomes a contact
//   fact. A run reads the whole book through search_contacts, a page at a time.
// Nothing here logs a name, a label, a number or an address.

const PURPOSES = ['storage_compute', 'model_processing'] as const;
type Purpose = (typeof PURPOSES)[number];
type Sql = Pick<SqlStorage, 'exec'>;
type ConsentRow = { purpose: Purpose; epoch: number; granted_at: number | null; withdrawn_at: number | null };
type Row = { device_id: string; contact_ref: string; display_name: string; label: string | null; phones: string; emails: string; organisation: string | null };
export type BookContact = Readonly<{ ref: string; name: string; label?: string; phones: readonly string[]; emails: readonly string[]; organisation?: string }>;
export type ContactsConsent = Readonly<{ source: 'contacts'; purpose: Purpose; version: number; status: 'not_granted' | 'granted' | 'withdrawn'; epoch: number; granted_at: string | null; withdrawn_at: string | null }>;
type ConsentChange = Readonly<{ request_id: string; source: 'contacts'; purpose: Purpose; action: 'grant' | 'withdraw'; expected_epoch: number }>;
export type ConsentChangeAnswer = Readonly<{ source: 'contacts'; purpose: Purpose; status: 'granted' | 'withdrawn'; epoch: number }> | Readonly<{ error: 'stale_epoch' | 'storage_consent_required' | 'idempotency_conflict' }>;

const DAY_MS = 24 * 60 * 60_000;
const RECEIPTS_KEPT_MS = DAY_MS;
// A full book whose pages stopped arriving is dropped after a day; the app starts a new snapshot.
const PAGES_KEPT_MS = DAY_MS;
const LIST_MAX = 50; // fence: schema (one page of the book; `next` pages the rest, so no contact is cut)

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
// The ref a contact is named by outside this book: stable per phone and contact, with no OS id in a prompt or a fact.
export const phoneContactRef = (deviceId: string, contactRef: string) => `phone:${md5Hex(`${deviceId}\u0000${contactRef}`).slice(0, 16)}`;
const contactOf = (row: Row): BookContact => ({
  ref: phoneContactRef(row.device_id, row.contact_ref), name: row.display_name, ...(row.label ? { label: row.label } : {}),
  phones: JSON.parse(row.phones) as string[], emails: JSON.parse(row.emails) as string[], ...(row.organisation ? { organisation: row.organisation } : {}),
});
const digestOf = (contact: PhoneContactV2) => md5Hex(JSON.stringify([contact.display_name, contact.label ?? null, contact.phones, contact.emails, contact.organisation ?? null]));
const contactFact = (device: string, contact: PhoneContactV2 | Readonly<{ contact_ref: string; removed: true }>, at: number): InboxFactInput => {
  const ref = phoneContactRef(device, contact.contact_ref);
  if ('removed' in contact) return { dedupe_key: inboxDedupeKey.contact('phone', ref, `removed:${at}`), occurred_at: at, body: { kind: 'contact', origin: 'phone', change: 'removed', contact_ref: ref, display_name: ref } };
  return {
    dedupe_key: inboxDedupeKey.contact('phone', ref, digestOf(contact)), occurred_at: at,
    body: { kind: 'contact', origin: 'phone', change: 'updated', contact_ref: ref, display_name: contact.display_name, ...(contact.label ? { label: contact.label } : {}),
      emails: contact.emails.map(email => email.toLowerCase()), phones: [...contact.phones], ...(contact.organisation ? { organisation: contact.organisation } : {}) },
  };
};

export type PhoneContactsBookDeps = Readonly<{
  now(): number;
  // Whether text names something the owner had Waldo forget (the claim store's bar).
  barred(text: string): boolean;
  // The owner's inbox, when the loop reads one (ONE_LOOP); the book stores without it.
  inbox?: Pick<InboxPort, 'append'>;
}>;

export const phoneContactsBook = (sql: Sql, deps: PhoneContactsBookDeps) => {
  sql.exec('CREATE TABLE IF NOT EXISTS phone_contacts_consent (purpose TEXT PRIMARY KEY, epoch INTEGER NOT NULL, granted_at INTEGER, withdrawn_at INTEGER)');
  sql.exec('CREATE TABLE IF NOT EXISTS phone_contacts_requests (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL)');
  sql.exec(`CREATE TABLE IF NOT EXISTS phone_contacts (device_id TEXT NOT NULL, contact_ref TEXT NOT NULL, display_name TEXT NOT NULL, label TEXT, phones TEXT NOT NULL,
    emails TEXT NOT NULL, organisation TEXT, digest TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (device_id, contact_ref))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS phone_contacts_pages (snapshot_id TEXT NOT NULL, device_id TEXT NOT NULL, page INTEGER NOT NULL, final INTEGER NOT NULL,
    contacts TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (snapshot_id, page))`);
  sql.exec('CREATE TABLE IF NOT EXISTS phone_contacts_snapshots (snapshot_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, pages INTEGER NOT NULL, at INTEGER NOT NULL)');

  const consent = (purpose: Purpose): ConsentRow | null => sql.exec<ConsentRow>('SELECT purpose, epoch, granted_at, withdrawn_at FROM phone_contacts_consent WHERE purpose = ?', purpose).toArray()[0] ?? null;
  const live = (purpose: Purpose) => { const row = consent(purpose); return row !== null && row.granted_at !== null && row.withdrawn_at === null; };
  const view = (purpose: Purpose): ContactsConsent => {
    const row = consent(purpose);
    return { source: 'contacts', purpose, version: PHONE_CONTEXT_CONSENT_VERSION_V1, status: row === null || row.granted_at === null ? 'not_granted' : row.withdrawn_at === null ? 'granted' : 'withdrawn',
      epoch: row?.epoch ?? 0, granted_at: iso(row?.granted_at ?? null), withdrawn_at: iso(row?.withdrawn_at ?? null) };
  };
  const readable = () => live('storage_compute') && live('model_processing');
  const prior = <T>(requestId: string, digest: string): T | 'idempotency_conflict' | null => {
    const row = sql.exec<{ digest: string; response: string }>('SELECT digest, response FROM phone_contacts_requests WHERE request_id = ?', requestId).toArray()[0];
    if (!row) return null;
    return row.digest === digest ? JSON.parse(row.response) as T : 'idempotency_conflict';
  };
  const keep = (requestId: string, digest: string, response: object) => {
    sql.exec('DELETE FROM phone_contacts_requests WHERE at < ?', deps.now() - RECEIPTS_KEPT_MS);
    sql.exec('INSERT INTO phone_contacts_requests (request_id, digest, response, at) VALUES (?, ?, ?, ?)', requestId, digest, JSON.stringify(response), deps.now());
  };
  const append = (facts: readonly InboxFactInput[]) => { for (const fact of facts) deps.inbox?.append(fact); };
  const purge = () => {
    for (const table of ['phone_contacts', 'phone_contacts_pages', 'phone_contacts_snapshots', 'phone_contacts_requests']) sql.exec(`DELETE FROM ${table}`);
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_facts'").toArray().length) {
      const search = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_search'").toArray().length > 0;
      for (const prefix of ['contact:phone:', 'onboarding:contacts:']) {
        if (search) sql.exec("DELETE FROM inbox_search WHERE ref IN (SELECT 'fact:' || seq FROM inbox_facts WHERE dedupe_key >= ? AND dedupe_key < ?)", prefix, `${prefix}\u{10ffff}`);
        sql.exec('DELETE FROM inbox_facts WHERE dedupe_key >= ? AND dedupe_key < ?', prefix, `${prefix}\u{10ffff}`);
      }
    }
  };
  const hidden = (row: Row) => [row.display_name, row.label ?? '', ...(JSON.parse(row.emails) as string[]), ...(JSON.parse(row.phones) as string[])].some(text => text !== '' && deps.barred(text));
  const stored = (device: string) => sql.exec<{ contact_ref: string; digest: string }>('SELECT contact_ref, digest FROM phone_contacts WHERE device_id = ?', device).toArray();
  const upsert = (device: string, contact: PhoneContactV2) => sql.exec(`INSERT INTO phone_contacts (device_id, contact_ref, display_name, label, phones, emails, organisation, digest, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (device_id, contact_ref) DO UPDATE SET display_name = excluded.display_name, label = excluded.label, phones = excluded.phones,
    emails = excluded.emails, organisation = excluded.organisation, digest = excluded.digest, updated_at = excluded.updated_at`,
    device, contact.contact_ref, contact.display_name, contact.label ?? null, JSON.stringify(contact.phones), JSON.stringify(contact.emails.map(email => email.toLowerCase())), contact.organisation ?? null, digestOf(contact), deps.now());
  // A device's whole book. Its first book is a baseline (counts only); a later one is a set of changes, each a contact fact.
  const replace = (device: string, contacts: readonly PhoneContactV2[]): { stored: number; removed: number; facts: InboxFactInput[] } => {
    const before = new Map(stored(device).map(row => [row.contact_ref, row.digest]));
    const first = before.size === 0;
    const facts: InboxFactInput[] = [];
    const seen = new Set<string>();
    for (const contact of contacts) {
      seen.add(contact.contact_ref);
      if (before.get(contact.contact_ref) === digestOf(contact)) continue;
      upsert(device, contact);
      if (!first) facts.push(contactFact(device, contact, deps.now()));
    }
    const gone = [...before.keys()].filter(ref => !seen.has(ref));
    for (const ref of gone) { sql.exec('DELETE FROM phone_contacts WHERE device_id = ? AND contact_ref = ?', device, ref); facts.push(contactFact(device, { contact_ref: ref, removed: true }, deps.now())); }
    return { stored: contacts.length, removed: gone.length, facts };
  };
  const visibleFacts = (facts: readonly InboxFactInput[]) => facts.filter(fact => {
    const body = fact.body as { kind: string; display_name?: string; label?: string; emails?: string[]; phones?: string[] };
    return body.kind !== 'contact' || ![body.display_name ?? '', body.label ?? '', ...(body.emails ?? []), ...(body.phones ?? [])].some(text => text !== '' && deps.barred(text));
  });

  return {
    consents: (): readonly ContactsConsent[] => PURPOSES.map(view),
    readable,
    // Grant or withdraw one purpose at the epoch the app last read. Model use sits on top of storage; withdrawing storage
    // withdraws model use with it and deletes the book in this same write.
    change(body: ConsentChange, digest: string): ConsentChangeAnswer {
      const replay = prior<ConsentChangeAnswer>(body.request_id, digest);
      if (replay !== null) return replay === 'idempotency_conflict' ? { error: replay } : replay;
      const now = consent(body.purpose)?.epoch ?? 0;
      if (now !== body.expected_epoch) return { error: 'stale_epoch' };
      if (body.action === 'grant' && body.purpose === 'model_processing' && !live('storage_compute')) return { error: 'storage_consent_required' };
      const epoch = now + 1;
      if (body.action === 'grant') {
        sql.exec(`INSERT INTO phone_contacts_consent (purpose, epoch, granted_at, withdrawn_at) VALUES (?, ?, ?, NULL)
          ON CONFLICT (purpose) DO UPDATE SET epoch = excluded.epoch, granted_at = excluded.granted_at, withdrawn_at = NULL`, body.purpose, epoch, deps.now());
      } else {
        sql.exec(`INSERT INTO phone_contacts_consent (purpose, epoch, granted_at, withdrawn_at) VALUES (?, ?, NULL, ?)
          ON CONFLICT (purpose) DO UPDATE SET epoch = excluded.epoch, withdrawn_at = excluded.withdrawn_at`, body.purpose, epoch, deps.now());
        if (body.purpose === 'storage_compute') {
          if (live('model_processing')) sql.exec('UPDATE phone_contacts_consent SET epoch = epoch + 1, withdrawn_at = ? WHERE purpose = ?', deps.now(), 'model_processing');
          purge();
        }
      }
      const answer: ConsentChangeAnswer = { source: 'contacts', purpose: body.purpose, status: body.action === 'grant' ? 'granted' : 'withdrawn', epoch };
      keep(body.request_id, digest, answer);
      return answer;
    },
    // One upload: refused without live storage at the epoch the app read. A delta changes contacts one by one, each a contact
    // fact. A full book replaces the sending phone's contacts only, once all its pages have landed.
    upload(body: ContactsUploadV2, digest: string): ContactsUploadResultV2 {
      const replay = prior<ContactsUploadResultV2>(body.request_id, digest);
      if (replay === 'idempotency_conflict') return { status: 'refused', reason: 'invalid_request' };
      if (replay !== null) return replay.status === 'stored' ? { ...replay, duplicate: true } : replay;
      const storage = consent('storage_compute');
      if (!live('storage_compute')) return { status: 'refused', reason: storage === null || storage.granted_at === null && storage.withdrawn_at === null ? 'consent_required' : 'consent_withdrawn' };
      if (storage!.epoch !== body.consent_epoch) return { status: 'refused', reason: 'stale_epoch' };
      sql.exec('DELETE FROM phone_contacts_pages WHERE at < ?', deps.now() - PAGES_KEPT_MS);
      let answer: ContactsUploadResultV2;
      if (body.mode === 'delta') {
        const facts: InboxFactInput[] = [];
        for (const contact of body.upserts) { upsert(body.device_id, contact); facts.push(contactFact(body.device_id, contact, deps.now())); }
        let removed = 0;
        for (const ref of body.removed) {
          const gone = sql.exec('DELETE FROM phone_contacts WHERE device_id = ? AND contact_ref = ? RETURNING contact_ref', body.device_id, ref).toArray().length;
          if (gone) { removed += 1; facts.push(contactFact(body.device_id, { contact_ref: ref, removed: true }, deps.now())); }
        }
        append(visibleFacts(facts));
        answer = { status: 'stored', stored: body.upserts.length, removed, duplicate: false };
      } else {
        const page = body.page ?? { snapshot_id: body.request_id, index: 0, final: true };
        const known = sql.exec<{ device_id: string }>('SELECT device_id FROM phone_contacts_snapshots WHERE snapshot_id = ?', page.snapshot_id).toArray()[0];
        const pages = sql.exec<{ device_id: string; page: number; final: number }>('SELECT device_id, page, final FROM phone_contacts_pages WHERE snapshot_id = ?', page.snapshot_id).toArray();
        const finalAt = pages.find(row => row.final === 1)?.page;
        if (known || pages.some(row => row.device_id !== body.device_id || row.page === page.index) || (page.final && finalAt !== undefined) || (finalAt !== undefined && page.index > finalAt)
          || (page.final && pages.some(row => row.page > page.index))) return { status: 'refused', reason: 'snapshot_conflict' };
        sql.exec('INSERT INTO phone_contacts_pages (snapshot_id, device_id, page, final, contacts, at) VALUES (?, ?, ?, ?, ?, ?)',
          page.snapshot_id, body.device_id, page.index, page.final ? 1 : 0, JSON.stringify(body.upserts), deps.now());
        const received = pages.length + 1;
        const last = page.final ? page.index : finalAt;
        const first = stored(body.device_id).length === 0;
        const facts: InboxFactInput[] = [onboardingFact('contacts', `${page.snapshot_id}:${page.index}`, deps.now(), { event: 'page', count: body.upserts.length })];
        let removed = 0;
        const complete = last !== undefined && received === last + 1;
        if (complete) {
          const rows = sql.exec<{ contacts: string }>('SELECT contacts FROM phone_contacts_pages WHERE snapshot_id = ? ORDER BY page', page.snapshot_id).toArray();
          const book = rows.flatMap(row => JSON.parse(row.contacts) as PhoneContactV2[]);
          const replaced = replace(body.device_id, book);
          removed = replaced.removed;
          sql.exec('DELETE FROM phone_contacts_pages WHERE snapshot_id = ?', page.snapshot_id);
          sql.exec('INSERT INTO phone_contacts_snapshots (snapshot_id, device_id, pages, at) VALUES (?, ?, ?, ?)', page.snapshot_id, body.device_id, received, deps.now());
          if (first) facts.push(onboardingFact('contacts', page.snapshot_id, deps.now(), { event: 'finished', outcome: 'done', count: book.length }));
          else facts.push(...replaced.facts);
        }
        append(visibleFacts(facts));
        answer = { status: 'stored', stored: body.upserts.length, removed, duplicate: false,
          ...(body.page ? { snapshot: { snapshot_id: page.snapshot_id, pages_received: Math.min(received, CONTACTS_SNAPSHOT_MAX_PAGES_V2), complete } } : {}) };
      }
      keep(body.request_id, digest, answer);
      return answer;
    },
    // How many contacts a run can read, for the run's inventory; null while model use is off.
    count(): number | null {
      if (!readable()) return null;
      return sql.exec<Row>('SELECT * FROM phone_contacts').toArray().filter(row => !hidden(row)).length;
    },
    // The book a page at a time, alphabetical by name, or the contacts a query names (in a name, label, organisation, address
    // or number). Empty while model use is off.
    list(options: Readonly<{ query?: string; cursor?: number; limit?: number }> = {}): Readonly<{ contacts: readonly BookContact[]; next: number | null; total: number }> {
      if (!readable()) return { contacts: [], next: null, total: 0 };
      const needle = options.query?.trim().toLowerCase();
      const digits = needle?.replace(/[^0-9]/g, '') ?? '';
      const rows = sql.exec<Row>('SELECT device_id, contact_ref, display_name, label, phones, emails, organisation FROM phone_contacts ORDER BY display_name COLLATE NOCASE, device_id, contact_ref').toArray()
        .filter(row => !hidden(row))
        .filter(row => !needle || [row.display_name, row.label ?? '', row.organisation ?? '', row.emails].some(text => text.toLowerCase().includes(needle))
          || (digits.length >= 3 && (JSON.parse(row.phones) as string[]).some(phone => phone.replace(/[^0-9]/g, '').includes(digits))));
      const limit = Math.min(Math.max(options.limit ?? 20, 1), LIST_MAX);
      const start = Math.max(options.cursor ?? 0, 0);
      const page = rows.slice(start, start + limit);
      return { contacts: page.map(contactOf), next: start + limit < rows.length ? start + limit : null, total: rows.length };
    },
    // The contacts that are one person: any of their addresses, or their name or label exactly. Empty while model use is off.
    matching(person: Readonly<{ emails: readonly string[]; names: readonly string[] }>): readonly BookContact[] {
      if (!readable()) return [];
      const emails = new Set(person.emails.map(email => email.trim().toLowerCase()).filter(Boolean));
      const names = new Set(person.names.map(name => name.trim().toLowerCase()).filter(Boolean));
      return sql.exec<Row>('SELECT device_id, contact_ref, display_name, label, phones, emails, organisation FROM phone_contacts').toArray()
        .filter(row => !hidden(row) && ((JSON.parse(row.emails) as string[]).some(email => emails.has(email)) || names.has(row.display_name.trim().toLowerCase()) || (row.label !== null && names.has(row.label.trim().toLowerCase()))))
        .map(contactOf);
    },
    // Addresses in the book, for whether a mail sender is one of the owner's people. This decides a fence, not what the model
    // sees, so it stands while the book is stored.
    addresses(): ReadonlySet<string> {
      if (!live('storage_compute')) return new Set();
      return new Set(sql.exec<Row>('SELECT * FROM phone_contacts').toArray().filter(row => !hidden(row)).flatMap(row => JSON.parse(row.emails) as string[]));
    },
    purge,
  };
};
export type PhoneContactsBook = ReturnType<typeof phoneContactsBook>;

// The forget purge's store for contact facts in the inbox (phone and Google): a fact naming a forgotten person (in its name,
// label, an address or a number) is deleted with its search row. The book itself keeps the row, hidden by the bar, so a phone
// that still holds the person does not bring them back.
export const contactFactsForgetStore = (sql: Sql): Readonly<{ name: string; run: (texts: readonly string[]) => number }> => ({
  name: 'contact_facts',
  run(texts) {
    const words = texts.map(text => text.trim().toLowerCase()).filter(Boolean);
    if (!words.length || !sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_facts'").toArray().length) return 0;
    const search = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_search'").toArray().length > 0;
    for (const { seq, body } of sql.exec<{ seq: number; body: string }>("SELECT seq, body FROM inbox_facts WHERE kind = 'contact'").toArray()) {
      const fact = JSON.parse(body) as { display_name?: string; label?: string; emails?: string[]; phones?: string[] };
      const fields = [fact.display_name ?? '', fact.label ?? '', ...(fact.emails ?? []), ...(fact.phones ?? [])].map(field => field.toLowerCase());
      if (!words.some(word => fields.some(field => field.includes(word)))) continue;
      if (search) sql.exec('DELETE FROM inbox_search WHERE ref = ?', `fact:${seq}`);
      sql.exec('DELETE FROM inbox_facts WHERE seq = ?', seq);
    }
    return 0;
  },
});

// The contacts half of the app's phone-context routes, answered by the owner's object behind the Worker's session check and
// rate limit: the contacts consents, a contacts consent change and an upload. Each body is checked against the contract here,
// and every write runs in one transaction with no I/O. Location stays with the Worker's route.
export const PHONE_CONTACTS_DO_PATH = '/app/v1/phone-context/';
const answer = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
export const phoneContactsRequest = async (request: Request, book: PhoneContactsBook, transaction: <T>(work: () => T) => T): Promise<Response> => {
  const op = new URL(request.url).pathname.slice(PHONE_CONTACTS_DO_PATH.length);
  if (request.method === 'GET' && op === 'consents') return answer({ consents: book.consents() });
  if (request.method !== 'POST' || (op !== 'consent' && op !== 'contacts')) return answer({ error: 'unavailable' }, 404);
  const text = await request.text();
  let value: unknown;
  try { value = JSON.parse(text); } catch { return answer({ status: 'refused', reason: 'invalid_request' }, 400); }
  const digest = md5Hex(text);
  if (op === 'consent') {
    const body = phoneContextConsentChangeV1Schema.safeParse(value);
    if (!body.success || body.data.source !== 'contacts') return answer({ status: 'refused', reason: 'invalid_request' }, 400);
    const changed = transaction(() => book.change({ ...body.data, source: 'contacts' }, digest));
    return 'error' in changed ? answer({ status: 'refused', reason: changed.error }, 409) : answer(changed);
  }
  const body = contactsUploadV2Schema.safeParse(value);
  if (!body.success) return answer({ status: 'refused', reason: 'invalid_request' }, 400);
  const stored = transaction(() => book.upload(body.data, digest));
  return answer(stored, stored.status === 'stored' ? 200 : stored.reason === 'invalid_request' ? 400 : 409);
};
