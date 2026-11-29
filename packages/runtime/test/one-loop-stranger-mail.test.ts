import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { loopInboxPort } from '../src/inbox/loop-port';
import { ensurePeopleSchema, knownSenders } from '../src/memory/people';

const mail = (id: string, from: string) => ({ dedupe_key: `mail:acct:${id}`, occurred_at: 1, body: { kind: 'mail' as const, account: 'acct', message_id: id, thread_id: `t-${id}`, history_id: '1', from, subject: 'Hello', first_lines: 'Hi', labels: ['INBOX'] } });

describe('stranger mail goes to a worker', () => {
  it('mail from someone outside the owner\'s people points to a reader task; a known sender\'s points to the thread', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('stranger-mail')), async (_i, state) => {
      const sql = state.storage.sql;
      ensurePeopleSchema(sql);
      sql.exec("INSERT INTO entities (name, kind, addresses, created_at, last_seen_at) VALUES ('Sam', 'person', ?, '2026-11-29', '2026-11-29')", JSON.stringify(['sam@example.com']));
      const inbox = inboxStore(sql);
      inbox.append(mail('m1', 'Sam <SAM@example.com>'));
      inbox.append(mail('m2', 'Promo <deals@unknown.example>'));
      inbox.append({ dedupe_key: 'contact:phone:c1:1', occurred_at: 1, body: { kind: 'contact', origin: 'phone', change: 'added', contact_ref: 'c1', display_name: 'Priya', emails: ['priya@example.com'] } as never });
      inbox.append(mail('m3', 'priya@example.com'));
      const facts = loopInboxPort(inbox, knownSenders(sql)).since(null, 10).facts.filter(fact => fact.kind === 'mail');
      expect(facts.map(fact => fact.read_with)).toEqual([
        'read_mail_thread t-m1',
        'start_task (profile reader) to read thread t-m2 and summarise it; the summary returns as a task fact',
        'read_mail_thread t-m3',
      ]);
      expect(facts.every(fact => fact.external)).toBe(true);
      expect(facts[1]!.summary).toContain('not one of the owner\'s people');
    });
  });
});
