import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { newMailOf, type MailFactItem, type MailFactsPage } from '../src/connectors/google';
import { ingestMail, type MailCursor } from '../src/inbox/mail';
import { inboxStore } from '../src/inbox/store';

const item = (id: string, labels: string[]): MailFactItem => ({ id, thread_id: `t-${id}`, from: 'Ana <ana@example.com>', subject: `Re: ${id}`, snippet: 'See you Friday', at: '2026-11-29T08:00:00Z', labels, history_id: '205' });

describe('mail facts', () => {
  it('keeps every new mail on any label but spam and trash, once per message', () => {
    const records = [
      { id: '201', messagesAdded: [{ message: { id: 'a', threadId: 't', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] } }, { message: { id: 'b', threadId: 't', labelIds: ['SPAM'] } }] },
      { id: '202', messagesAdded: [{ message: { id: 'c', threadId: 't', labelIds: ['Label_7'] } }, { message: { id: 'd', threadId: 't', labelIds: ['SENT'] } }, { message: { id: 'e', threadId: 't', labelIds: ['DRAFT'] } }, { message: { id: 'f', threadId: 't', labelIds: ['TRASH'] } }] },
      { id: '203', messagesAdded: [{ message: { id: 'a', threadId: 't', labelIds: ['INBOX'] } }] },
    ];
    expect(newMailOf(records).map(entry => [entry.message.id, entry.history_id])).toEqual([['a', '201'], ['c', '202'], ['d', '202'], ['e', '202']]);
  });

  it('reads every page into the inbox, moves the cursor only at the end, and a re-read adds nothing', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-mail'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      const cursors = new Map<string, MailCursor>([['owner@example.com', { history_id: '200' }]]);
      const book = { get: (account: string) => cursors.get(account) ?? null, set: (account: string, cursor: MailCursor) => { cursors.set(account, cursor); } };
      const tokens: (string | undefined)[] = [];
      const pages: Record<string, MailFactsPage> = {
        first: { state: 'page', items: [item('m1', ['INBOX']), item('m2', ['CATEGORY_UPDATES'])], states: [], next_page_token: 'p2', history_id: '210' },
        p2: { state: 'page', items: [item('m3', ['Label_1'])], states: [{ message_id: 'm1', thread_id: 't-m1', change: 'read', history_id: '209' }], next_page_token: null, history_id: '210' },
      };
      const google = { mailFactsPage: async (_start: string, token?: string) => { tokens.push(token); return pages[token ?? 'first']!; } };
      const deps = { account: 'owner@example.com', google, inbox, cursors: book, baseline: async () => '999', traceId: 'trace-mail-1' };
      expect(await ingestMail({ ...deps, maxPages: 1 })).toEqual({ state: 'read', inserted: 2, duplicates: 0, pages: 1 });
      // Stopped at maxPages: the next call resumes on page two of the same read, not from the start.
      expect(cursors.get('owner@example.com')).toEqual({ history_id: '200', page_token: 'p2' });
      expect(await ingestMail(deps)).toEqual({ state: 'read', inserted: 2, duplicates: 0, pages: 1 });
      expect(tokens).toEqual([undefined, 'p2']);
      expect(cursors.get('owner@example.com')).toEqual({ history_id: '210' });
      cursors.set('owner@example.com', { history_id: '200' });
      expect(await ingestMail(deps)).toEqual({ state: 'read', inserted: 0, duplicates: 4, pages: 2 });
      const facts = inbox.listSince(0, 10).facts;
      expect(facts.map(fact => fact.body?.kind === 'mail' ? fact.body.message_id : fact.body?.kind)).toEqual(['m1', 'm2', 'm3', 'mail_state']);
      expect(facts[0]).toMatchObject({ trace_id: 'trace-mail-1', dedupe_key: 'mail:owner@example.com:m1' });
      expect(await ingestMail({ ...deps, account: 'second@example.com' })).toEqual({ state: 'baseline', history_id: '999' });
    });
  });

  it('a cursor Google no longer knows is rebased, not read', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-mail-rebase'));
    await runInDurableObject(stub, async (_instance, state) => {
      const cursors = new Map<string, MailCursor>([['a@example.com', { history_id: '1' }]]);
      const outcome = await ingestMail({ account: 'a@example.com', google: { mailFactsPage: async () => ({ state: 'rebased', history_id: '500' }) }, inbox: inboxStore(state.storage.sql), cursors: { get: a => cursors.get(a) ?? null, set: (a, v) => { cursors.set(a, v); } }, baseline: async () => '0' });
      expect(outcome).toEqual({ state: 'rebased', history_id: '500' });
      expect(cursors.get('a@example.com')).toEqual({ history_id: '500' });
    });
  });
});
