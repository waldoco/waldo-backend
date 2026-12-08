import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import type { GoogleClient, MailFactItem, MailStateItem } from '../connectors/google';
import type { InboxPort } from './store';

// Every new mail on one account becomes an inbox fact. The per-mail ledger is the inbox itself: a fact keyed on
// account and Gmail message id, carrying the historyId it arrived in. The account's cursor (a Gmail historyId) moves only
// after every page of that read is appended, so a crash mid-read re-reads pages and the dedupe key absorbs the repeats.
// named: the address the tools take for this account (read_thread, weigh_mail), in the body and the dedupe key, so a mail the
// backfill (keyed by address) and a push (named by connection id) both bring is one fact.
export const mailFactInput = (account: string, item: MailFactItem, traceId?: string, named = account): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.mail(named, item.id),
  occurred_at: Number.isFinite(Date.parse(item.at)) && Date.parse(item.at) > 0 ? Date.parse(item.at) : 0,
  ...(traceId ? { trace_id: traceId } : {}),
  body: {
    kind: 'mail', account: named.toLowerCase(), message_id: item.id, thread_id: item.thread_id || item.id, history_id: /^\d{1,30}$/.test(item.history_id) ? item.history_id : '0',
    from: item.from.slice(0, 320), subject: item.subject.slice(0, 998), labels: item.labels.slice(0, 64).map(label => label.slice(0, 128)), first_lines: item.snippet,
  },
});

// history_id is where the account's read starts; page_token, when set, is a read stopped part way (at maxPages), so the
// next call resumes on that page of the same read instead of starting over and never getting past a large backlog.
export const mailStateInput = (account: string, state: MailStateItem, traceId?: string, named = account): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.mailState(named, state.message_id, state.history_id, state.change),
  occurred_at: 0,
  ...(traceId ? { trace_id: traceId } : {}),
  body: { kind: 'mail_state', account: named.toLowerCase(), message_id: state.message_id, thread_id: state.thread_id || state.message_id, history_id: state.history_id, change: state.change },
});

export type MailCursor = Readonly<{ history_id: string; page_token?: string }>;
export type MailCursorBook = Readonly<{ get(account: string): MailCursor | null; set(account: string, cursor: MailCursor): void }>;
export type MailIngestOutcome = Readonly<{ state: 'read'; inserted: number; duplicates: number; pages: number }> | Readonly<{ state: 'rebased' | 'baseline'; history_id: string }>;

// A fresh account has no cursor: the read starts at the mailbox's current point (the backfill covers the 15 days before).
// Pages are bounded per call (maxPages, at most 100 history records and their metadata reads each, so a call stays far
// inside the Workers subrequest limit); a read stopped there resumes on its next page at the next call.
export const ingestMail = async (deps: Readonly<{
  account: string; google: Required<Pick<GoogleClient, 'mailFactsPage'>> & Pick<GoogleClient, 'account'>; inbox: InboxPort; cursors: MailCursorBook;
  baseline(): Promise<string>; traceId?: string; maxPages?: number;
}>): Promise<MailIngestOutcome> => {
  const held = deps.cursors.get(deps.account);
  if (held === null) { const start = await deps.baseline(); deps.cursors.set(deps.account, { history_id: start }); return { state: 'baseline', history_id: start }; }
  // A push names the account by its connection id; the fact names it by the address read_thread takes.
  const named = deps.google.account?.email ?? deps.account;
  let inserted = 0, duplicates = 0, pages = 0, pageToken = held.page_token;
  for (;;) {
    const page = await deps.google.mailFactsPage(held.history_id, pageToken);
    if (page.state === 'rebased') { deps.cursors.set(deps.account, { history_id: page.history_id }); return { state: 'rebased', history_id: page.history_id }; }
    pages += 1;
    for (const item of page.items) deps.inbox.append(mailFactInput(deps.account, item, deps.traceId, named)).state === 'inserted' ? inserted += 1 : duplicates += 1;
    for (const state of page.states) deps.inbox.append(mailStateInput(deps.account, state, deps.traceId, named)).state === 'inserted' ? inserted += 1 : duplicates += 1;
    if (!page.next_page_token) { deps.cursors.set(deps.account, { history_id: page.history_id }); break; }
    pageToken = page.next_page_token;
    if (pages >= (deps.maxPages ?? 5)) { deps.cursors.set(deps.account, { history_id: held.history_id, page_token: pageToken }); break; }
  }
  return { state: 'read', inserted, duplicates, pages };
};
