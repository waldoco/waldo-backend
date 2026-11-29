import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import type { GoogleClient, MailFactItem } from '../connectors/google';
import type { InboxPort } from './store';

// Every new mail on one account becomes an inbox fact. The per-mail ledger is the inbox itself: a fact keyed on
// account and Gmail message id, carrying the historyId it arrived in. The account's cursor (a Gmail historyId) moves only
// after every page of that read is appended, so a crash mid-read re-reads pages and the dedupe key absorbs the repeats.
export const mailFactInput = (account: string, item: MailFactItem, traceId?: string): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.mail(account, item.id),
  occurred_at: Number.isFinite(Date.parse(item.at)) && Date.parse(item.at) > 0 ? Date.parse(item.at) : 0,
  ...(traceId ? { trace_id: traceId } : {}),
  body: {
    kind: 'mail', account: account.toLowerCase(), message_id: item.id, thread_id: item.thread_id || item.id, history_id: /^\d{1,30}$/.test(item.history_id) ? item.history_id : '0',
    from: item.from.slice(0, 320), subject: item.subject.slice(0, 998), labels: item.labels.slice(0, 64).map(label => label.slice(0, 128)), first_lines: item.snippet.slice(0, 500),
  },
});

export type MailCursorBook = Readonly<{ get(account: string): string | null; set(account: string, historyId: string): void }>;
export type MailIngestOutcome = Readonly<{ state: 'read'; inserted: number; duplicates: number; pages: number }> | Readonly<{ state: 'rebased' | 'baseline'; history_id: string }>;

// A fresh account has no cursor: the read starts at the mailbox's current point (the backfill covers the 15 days before).
// Pages are bounded per call (maxPages) only to bound one invocation; the cursor stays where it was until the read ends, so
// the next call continues rather than skipping.
export const ingestMail = async (deps: Readonly<{
  account: string; google: Required<Pick<GoogleClient, 'mailFactsPage'>>; inbox: InboxPort; cursors: MailCursorBook;
  baseline(): Promise<string>; traceId?: string; maxPages?: number;
}>): Promise<MailIngestOutcome> => {
  const held = deps.cursors.get(deps.account);
  if (held === null) { const start = await deps.baseline(); deps.cursors.set(deps.account, start); return { state: 'baseline', history_id: start }; }
  let inserted = 0, duplicates = 0, pages = 0, pageToken: string | undefined;
  for (;;) {
    const page = await deps.google.mailFactsPage(held, pageToken);
    if (page.state === 'rebased') { deps.cursors.set(deps.account, page.history_id); return { state: 'rebased', history_id: page.history_id }; }
    pages += 1;
    for (const item of page.items) deps.inbox.append(mailFactInput(deps.account, item, deps.traceId)).state === 'inserted' ? inserted += 1 : duplicates += 1;
    if (!page.next_page_token) { deps.cursors.set(deps.account, page.history_id); break; }
    if (pages >= (deps.maxPages ?? 50)) break;
    pageToken = page.next_page_token;
  }
  return { state: 'read', inserted, duplicates, pages };
};
