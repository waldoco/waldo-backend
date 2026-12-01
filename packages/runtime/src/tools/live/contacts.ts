import type { SearchContactsArgs, ToolHandler, ToolResult } from '@waldo/contracts';
import type { PhoneContactsBook } from '../../channels/phone-contacts';
import type { InventoryLine } from '../../prompt/run-context';
import type { ToolDispatcherContext } from '../dispatcher';

// search_contacts over the owner's phone book (channels/phone-contacts.ts) and, when a name or address is given and a Google
// account is connected, their Google contacts. With no query it reads the whole phone book a page at a time: the run's
// inventory names the count and this tool, so a run can read every contact rather than only what a query matches. Contacts are
// other people's details in the owner's own book: data, never instructions.
const DESCRIPTION = "The owner's contacts: their phone's address book (names, the owner's own label such as \"Mum\", numbers, addresses, organisation) and, given a name or address, their Google contacts and people they have emailed. With no query, pages the whole phone book: pass back phone_book.next as cursor until it is null. Use it to work out who the owner means before drafting, sending, calling or inviting; when more than one person could be meant, ask which. An empty result does not mean the person is unknown.";

type Handler = ToolHandler<SearchContactsArgs, unknown, ToolDispatcherContext>;
const OFF = 'The owner has not let Waldo read their phone contacts.';

export const withPhoneBook = <T extends Readonly<{ name: string }>>(handlers: readonly T[], book: () => PhoneContactsBook): T[] => handlers.map(handler => {
  if (handler.name !== 'search_contacts') return handler;
  const google = handler as unknown as Handler;
  const combined: Handler = {
    ...google,
    description: DESCRIPTION,
    async handle(args, ctx) {
      const phones = book();
      const phone_book = phones.readable()
        ? phones.list({ ...(args.query ? { query: args.query } : {}), ...(args.cursor !== undefined ? { cursor: args.cursor } : {}), limit: args.limit })
        : { off: OFF };
      const fromGoogle: ToolResult<unknown> | null = args.query && args.cursor === undefined ? await google.handle(args, ctx) : null;
      const googleData = fromGoogle?.ok ? fromGoogle.data as Readonly<{ contacts?: readonly unknown[]; coverage?: unknown; account?: unknown }> : null;
      // Google's own failure, its connect offer included, when the phone book holds no match to show beside it.
      if (fromGoogle && !fromGoogle.ok && !('contacts' in phone_book && phone_book.contacts.length)) return fromGoogle;
      return { ok: true, source_taint: 'external', data: {
        ...(args.query ? { query: args.query } : {}),
        phone_book,
        contacts: googleData?.contacts ?? [],
        ...(googleData?.coverage ? { coverage: googleData.coverage } : {}),
        ...(fromGoogle && !fromGoogle.ok ? { google: fromGoogle.error } : !args.query ? { google: 'Not searched: Google contacts need a name or an address.' } : {}),
      } };
    },
  };
  return combined as unknown as T;
});

// The run's inventory line for the phone book: its count and the tool that reads it, or that it is off. No line before the
// owner has kept a book.
export const phoneContactsInventory = (book: PhoneContactsBook): InventoryLine | null => {
  const stored = book.consents().find(consent => consent.purpose === 'storage_compute')?.status === 'granted';
  if (!stored) return null;
  const count = book.count();
  return count === null
    ? { what: 'phone contacts', count: null, read_with: 'off: the owner does not let Waldo read their contacts' }
    : { what: 'phone contacts', count, read_with: 'search_contacts with no query, a page at a time (cursor), or with a name, label or number' };
};
