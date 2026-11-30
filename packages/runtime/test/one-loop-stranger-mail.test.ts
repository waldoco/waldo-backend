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
        'read_thread {"thread_id":"t-m1","account":"acct"}',
        'start_task (profile reader) to read thread t-m2 on account acct and summarise it; the summary returns as a task fact',
        'read_thread {"thread_id":"t-m3","account":"acct"}',
      ]);
      expect(facts.every(fact => fact.external)).toBe(true);
      expect(facts[1]!.summary).toContain('not one of the owner\'s people');
    });
  });
});

describe('a calendar fact points at the read that opens its event', () => {
  it('a Google event names query_calendar with its account, calendar and window; a phone event names query_phone_calendar; a cancelled one its old times', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('loop-port-calendar-read')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      const event = (id: string, account: string, over: Record<string, unknown>) => ({ dedupe_key: `calendar:${account}:primary:${id}:1`, occurred_at: 1,
        body: { kind: 'calendar' as const, account, calendar_id: 'primary', event_id: id, change: 'created' as const, title: 'Offsite', starts_at: '2026-12-02T09:00:00Z', ends_at: '2026-12-02T10:00:00Z', ...over } });
      inbox.append(event('e1', 'owner@example.com', {}));
      inbox.append(event('e2', 'phone', { starts_at: '2026-12-03T09:00:00Z', ends_at: null }));
      inbox.append(event('e3', 'owner@example.com', { change: 'cancelled', starts_at: null, ends_at: null, previous_starts_at: '2026-12-04T09:00:00Z', previous_ends_at: '2026-12-04T09:30:00Z' }));
      expect(loopInboxPort(inbox).since(null, 10).facts.map(fact => fact.read_with)).toEqual([
        'query_calendar {"account":"owner@example.com","calendar_id":"primary","date_range":{"from":"2026-12-02T09:00:00.000Z","to":"2026-12-02T10:00:00.000Z"}}',
        'query_phone_calendar {"date_range":{"from":"2026-12-03T09:00:00.000Z","to":"2026-12-03T10:00:00.000Z"}}',
        'query_calendar {"account":"owner@example.com","calendar_id":"primary","date_range":{"from":"2026-12-04T09:00:00.000Z","to":"2026-12-04T09:30:00.000Z"}}',
      ]);
    });
  });
});
