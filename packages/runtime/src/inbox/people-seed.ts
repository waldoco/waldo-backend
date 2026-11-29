import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import type { PhoneContactV1 } from '../../../contracts/src/app/contacts-location';
import { md5Hex } from '../channels/md5';

// People are seeded from the owner's phone and Google contacts: each contact becomes a contact fact, which the brain reads
// and turns into People entries as proposals. The version in the dedupe key is a digest of what the contact says, so an
// unchanged contact re-sent is a duplicate and an edited one is a new fact.
export type GoogleContact = Readonly<{ resource_name: string; name: string; emails: readonly string[]; phones: readonly string[]; organisation?: string }>;

const fact = (origin: 'phone' | 'google', change: 'added' | 'updated' | 'removed', ref: string, name: string, emails: readonly string[], phones: readonly string[], organisation: string | undefined, at: number): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.contact(origin, ref, md5Hex(JSON.stringify([change, name, emails, phones, organisation ?? null]))),
  occurred_at: at,
  body: { kind: 'contact', origin, change, contact_ref: ref.slice(0, 256), display_name: name.slice(0, 200) || ref.slice(0, 200),
    emails: emails.slice(0, 10).map(email => email.toLowerCase().slice(0, 320)), phones: phones.slice(0, 10).map(phone => phone.slice(0, 32)), ...(organisation ? { organisation: organisation.slice(0, 200) } : {}) },
});

export const phoneContactFacts = (upserts: readonly PhoneContactV1[], removed: readonly string[], at: number): readonly InboxFactInput[] => [
  ...upserts.map(contact => fact('phone', 'updated', contact.contact_ref, contact.display_name, contact.emails, contact.phones, contact.organisation, at)),
  ...removed.map(ref => fact('phone', 'removed', ref, ref, [], [], undefined, at)),
];
export const googleContactFacts = (contacts: readonly GoogleContact[], at: number): readonly InboxFactInput[] =>
  contacts.map(contact => fact('google', 'updated', contact.resource_name, contact.name, contact.emails, contact.phones, contact.organisation, at));

// The Google contacts seeding caller: every page of the owner's saved contacts, delivered as contact facts.
export const seedGoogleContacts = async (google: Readonly<{ contactsPage(pageToken?: string): Promise<Readonly<{ contacts: readonly GoogleContact[]; next: string | null }>> }>, deliver: (facts: readonly InboxFactInput[]) => Promise<unknown>, now: number, maxPages = 25): Promise<number> => {
  let token: string | undefined, seen = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const found = await google.contactsPage(token);
    seen += found.contacts.length;
    if (found.contacts.length) await deliver(googleContactFacts(found.contacts, now));
    if (!found.next) break;
    token = found.next;
  }
  return seen;
};
