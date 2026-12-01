import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SearchContactsArgs, ToolHandler, ToolResult } from '@waldo/contracts';
import type { ContactsUploadV2, PhoneContactV2 } from '../../contracts/src/app/contacts-location';
import { phoneContactsBook, type PhoneContactsBook } from '../src/channels/phone-contacts';
import { inboxStore } from '../src/inbox/store';
import { knownSenders } from '../src/memory/people';
import { phoneContactsInventory, withPhoneBook } from '../src/tools/live/contacts';
import { deepReadHandlers } from '../src/tools/live/deep-reads';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';

// Synthetic contacts: made-up names, numbers and addresses.
const NOW = Date.parse('2026-11-30T10:00:00Z');
const ana: PhoneContactV2 = { contact_ref: '11', display_name: 'Ana Fixture', label: 'Mum', phones: ['+91 98000 00001'], emails: ['ana@example.test'] };
const raj: PhoneContactV2 = { contact_ref: '12', display_name: 'Raj Fixture', phones: ['+91 98000 00002'], emails: [] };
const zed: PhoneContactV2 = { contact_ref: '13', display_name: 'Zed Fixture', phones: [], emails: ['zed@example.test'] };
let n = 0;
const rid = () => `req-${(n += 1).toString().padStart(8, '0')}`;
const upload = (upserts: PhoneContactV2[]): ContactsUploadV2 => ({ request_id: rid(), device_id: 'device-android-0001', consent_epoch: 1, mode: 'full', upserts, removed: [] });
const grant = (book: PhoneContactsBook, purpose: 'storage_compute' | 'model_processing') => book.change({ request_id: rid(), source: 'contacts', purpose, action: 'grant', expected_epoch: 0 }, rid());
const inBook = <T>(work: (book: PhoneContactsBook, sql: SqlStorage) => T | Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`phone-contacts-readers-${n += 1}`)), (_i, state) =>
    work(phoneContactsBook(state.storage.sql, { now: () => NOW, barred: () => false, inbox: inboxStore(state.storage.sql, () => NOW) }), state.storage.sql));

type Search = ToolHandler<SearchContactsArgs, unknown, ToolDispatcherContext>;
const NOT_GRANTED = { ok: false, error: 'Google (contacts) is not authorized for this account yet.', code: 'auth_failed', connect: { service: 'contacts', reason: 'scope_missing' } } as const;
const googleSearch = (refuses = false) => {
  const calls: SearchContactsArgs[] = [];
  const handler: Search = { name: 'search_contacts', description: 'google', schema: null as never, trigger_allowlist: [], autonomy_gated: false, requires_connector: true,
    async handle(args) { calls.push(args); if (refuses) return NOT_GRANTED as never; return { ok: true, data: { query: args.query, contacts: [{ name: 'Priya Google', emails: ['priya@example.test'], source: 'contacts' }], coverage: { matching: 'prefix' } }, source_taint: 'external' } as ToolResult<unknown>; } };
  return { handler, calls };
};
const search = async (book: PhoneContactsBook, args: Partial<SearchContactsArgs>, refuses = false) => {
  const google = googleSearch(refuses);
  const [tool] = withPhoneBook([google.handler], () => book) as Search[];
  const result = await tool!.handle({ limit: 5, ...args } as SearchContactsArgs, undefined as never);
  return { result: result as Extract<ToolResult<unknown>, { ok: true }> & { data: Record<string, unknown> }, calls: google.calls, tool: tool! };
};

describe('search_contacts over the phone book', () => {
  it('pages the whole phone book with no query and does not ask Google', async () => {
    await inBook(async book => {
      grant(book, 'storage_compute'); grant(book, 'model_processing');
      book.upload(upload([zed, raj, ana]), 'a');
      const first = await search(book, { limit: 2 });
      expect(first.calls).toEqual([]);
      expect(first.result).toMatchObject({ ok: true, source_taint: 'external', data: { phone_book: { total: 3, next: 2 }, contacts: [] } });
      expect((first.result.data.phone_book as { contacts: { name: string }[] }).contacts.map(contact => contact.name)).toEqual(['Ana Fixture', 'Raj Fixture']);
      const second = await search(book, { limit: 2, cursor: 2 });
      expect(second.result.data.phone_book).toMatchObject({ contacts: [{ name: 'Zed Fixture' }], next: null });
      expect(first.tool.description.length).toBeLessThanOrEqual(1024);
      expect(first.tool.requires_connector).toBe(true);
    });
  });

  it('with a query, matches the phone book and adds Google\'s matches', async () => {
    await inBook(async book => {
      grant(book, 'storage_compute'); grant(book, 'model_processing');
      book.upload(upload([ana, raj]), 'a');
      const found = await search(book, { query: 'mum' });
      expect(found.calls.map(call => call.query)).toEqual(['mum']);
      expect(found.result.data).toMatchObject({ query: 'mum', phone_book: { contacts: [{ name: 'Ana Fixture', label: 'Mum', phones: ['+91 98000 00001'] }] }, contacts: [{ name: 'Priya Google' }] });
    });
  });

  it('says the phone book is off while model use is off, and still searches Google', async () => {
    await inBook(async book => {
      grant(book, 'storage_compute');
      book.upload(upload([ana]), 'a');
      const found = await search(book, { query: 'ana' });
      expect(found.result.data.phone_book).toEqual({ off: "The owner has not let Waldo read their phone contacts." });
      expect(JSON.stringify(found.result.data)).not.toContain('Ana Fixture');
      expect(found.calls).toHaveLength(1);
    });
  });
});

describe('search_contacts when Google is not granted', () => {
  it('shows the phone book\'s matches with Google\'s refusal beside them', async () => {
    await inBook(async book => {
      grant(book, 'storage_compute'); grant(book, 'model_processing');
      book.upload(upload([ana]), 'a');
      const found = await search(book, { query: 'ana' }, true);
      expect(found.result).toMatchObject({ ok: true, data: { phone_book: { contacts: [{ name: 'Ana Fixture' }] }, contacts: [], google: NOT_GRANTED.error } });
    });
  });

  it('is Google\'s refusal, with its connect offer, when the phone book has no match', async () => {
    await inBook(async book => {
      grant(book, 'storage_compute'); grant(book, 'model_processing');
      book.upload(upload([ana]), 'a');
      expect((await search(book, { query: 'meera' }, true)).result).toEqual(NOT_GRANTED);
    });
  });
});

describe('the other readers of the phone book', () => {
  it('names the book in the run inventory with its count, says when it is off, and is absent before any book', async () => {
    await inBook(book => {
      expect(phoneContactsInventory(book)).toBeNull();
      grant(book, 'storage_compute');
      book.upload(upload([ana, raj]), 'a');
      expect(phoneContactsInventory(book)).toEqual({ what: 'phone contacts', count: null, read_with: 'off: the owner does not let Waldo read their contacts' });
      grant(book, 'model_processing');
      expect(phoneContactsInventory(book)).toMatchObject({ what: 'phone contacts', count: 2, read_with: expect.stringContaining('search_contacts with no query') });
    });
  });

  it('counts a phone contact as a known sender while the book is stored, with model use on or off', async () => {
    await inBook((book, sql) => {
      const known = knownSenders(sql, () => book.addresses());
      expect(known('Ana <ana@example.test>')).toBe(false);
      grant(book, 'storage_compute');
      book.upload(upload([ana]), 'a');
      expect([known('Ana <ana@example.test>'), known('stranger@example.test')]).toEqual([true, false]);
      grant(book, 'model_processing');
      expect(known('Ana <ana@example.test>')).toBe(true);
      expect(book.change({ request_id: rid(), source: 'contacts', purpose: 'model_processing', action: 'withdraw', expected_epoch: 1 }, rid())).toMatchObject({ status: 'withdrawn' });
      expect(book.readable()).toBe(false);
      expect(known('Ana <ana@example.test>')).toBe(true);
      expect(knownSenders(sql)('Ana <ana@example.test>')).toBe(false);
    });
  });

  it('stops counting a contact once it is removed from the phone, and every contact once storage is withdrawn', async () => {
    await inBook((book, sql) => {
      const known = knownSenders(sql, () => book.addresses());
      grant(book, 'storage_compute');
      book.upload(upload([ana, zed]), 'a');
      expect([known('ana@example.test'), known('zed@example.test')]).toEqual([true, true]);
      expect(book.upload({ request_id: rid(), device_id: 'device-android-0001', consent_epoch: 1, mode: 'delta', upserts: [], removed: [ana.contact_ref] }, 'b')).toMatchObject({ stored: expect.anything() });
      expect([known('ana@example.test'), known('zed@example.test')]).toEqual([false, true]);
      book.change({ request_id: rid(), source: 'contacts', purpose: 'storage_compute', action: 'withdraw', expected_epoch: 1 }, rid());
      expect(known('zed@example.test')).toBe(false);
    });
  });

  it('joins the person view with the phone contacts that are the person, by address, name or label', async () => {
    await inBook(async (book, sql) => {
      grant(book, 'storage_compute'); grant(book, 'model_processing');
      book.upload(upload([ana, raj, zed]), 'a');
      const clock = { now: () => new Date(NOW), timezone: 'Asia/Kolkata' };
      const tools = deepReadHandlers(() => inboxStore(sql, () => NOW), clock, null as never, undefined, () => book);
      const view = tools.find(tool => tool.name === 'person_view') as unknown as { handle(args: unknown): Promise<{ ok: true; data: { phone_book: { name: string }[] } }> };
      expect((await view.handle({ emails: ['ana@example.test'], max: 10 })).data.phone_book.map(contact => contact.name)).toEqual(['Ana Fixture']);
      expect((await view.handle({ emails: [], name: 'Mum', max: 10 })).data.phone_book.map(contact => contact.name)).toEqual(['Ana Fixture']);
      expect((await view.handle({ emails: [], name: 'raj fixture', max: 10 })).data.phone_book.map(contact => contact.name)).toEqual(['Raj Fixture']);
    });
  });
});
