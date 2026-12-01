import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxDedupeKey, inboxFactInputSchema } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';

const mail = (n: number) => ({
  dedupe_key: inboxDedupeKey.mail('Owner@example.com', `m${n}`), occurred_at: 1_000 + n, trace_id: 'trace-0001',
  body: { kind: 'mail' as const, account: 'owner@example.com', message_id: `m${n}`, thread_id: `t${n}`, history_id: String(100 + n), from: 'Riya <riya@example.com>', subject: `Physio slot ${n}`, labels: ['INBOX', 'CATEGORY_UPDATES'], first_lines: 'Friday at five works' },
});

describe('inbox facts', () => {
  it('stores each fact once, pages every fact without dropping, and ages on read', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-paging'));
    await runInDurableObject(stub, async (_instance, state) => {
      let now = 5_000;
      const woke: number[] = [];
      const inbox = inboxStore(state.storage.sql, () => now, seq => woke.push(seq));
      for (let n = 1; n <= 5; n += 1) expect(inbox.append(mail(n)).state).toBe('inserted');
      expect(inbox.append(mail(3))).toEqual({ state: 'duplicate', seq: 3 });
      expect(woke).toEqual([1, 2, 3, 4, 5]);
      const first = inbox.listSince(0, 2);
      expect(first.facts.map(f => f.seq)).toEqual([1, 2]);
      expect(first).toMatchObject({ next: 2, remaining: 3 });
      expect(first.facts[0]).toMatchObject({ age_ms: 3_999, received_at: 5_000, trace_id: 'trace-0001' });
      const second = inbox.listSince(first.next!, 2), third = inbox.listSince(second.next!, 2);
      expect([...second.facts, ...third.facts].map(f => f.seq)).toEqual([3, 4, 5]);
      expect(third).toMatchObject({ next: null, remaining: 0 });
      now = 9_000;
      expect(inbox.get(1)?.age_ms).toBe(7_999);
      expect(inbox.latest()).toBe(5);
      expect(() => inbox.listSince(0, 0)).toThrow(RangeError);
    });
  });

  it('searches mail facts and notes, and erases both', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-search'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(mail(1));
      inbox.indexNote('n1', 'Owner prefers physio on Fridays', 10);
      const refs = inbox.search('physio', 10).map(hit => hit.ref).sort();
      expect(refs).toEqual(['fact:1', 'note:n1']);
      state.storage.sql.exec("UPDATE inbox_facts SET body = '{\"kind\":\"retired\"}' WHERE seq = 1");
      expect(inbox.listSince(0, 10).facts).toMatchObject([{ seq: 1, unreadable: true, body: null }]);
      inbox.removeNote('n1');
      expect(inbox.search('physio', 10).map(hit => hit.ref)).toEqual(['fact:1']);
      expect(inbox.search('?!', 10)).toEqual([]);
      inbox.erase();
      expect(inbox.listSince(0, 10).facts).toEqual([]);
      expect(inbox.search('physio', 10)).toEqual([]);
    });
  });

  it('refuses a health fact that carries a number or free text, and unknown kinds', () => {
    const health = { dedupe_key: 'health:healthkit:2026-11-29:b1', occurred_at: 1, body: { kind: 'health_landed', source: 'healthkit', day: '2026-11-29', signals: ['hrv', 'sleep'] } };
    expect(inboxFactInputSchema.safeParse(health).success).toBe(true);
    expect(inboxFactInputSchema.safeParse({ ...health, body: { ...health.body, value: 42 } }).success).toBe(false);
    expect(inboxFactInputSchema.safeParse({ ...health, body: { ...health.body, signals: ['hrv 42'] } }).success).toBe(false);
    expect(inboxFactInputSchema.safeParse({ ...health, body: { kind: 'tweet' } }).success).toBe(false);
  });

  it('takes an announcement fact as the team\'s copy only, and refuses one with extra fields or oversize copy', () => {
    const fact = { dedupe_key: 'announcement:ann-1', occurred_at: 1, body: { kind: 'announcement', announcement_id: 'ann-1', title: 'Waldo reads your Oura ring', why: 'Your sleep and readiness can shape the day plan.' } };
    expect(inboxFactInputSchema.safeParse(fact).success).toBe(true);
    expect(inboxFactInputSchema.safeParse({ ...fact, body: { ...fact.body, say: 'Tell them now.' } }).success).toBe(false);
    expect(inboxFactInputSchema.safeParse({ ...fact, body: { ...fact.body, title: 'x'.repeat(121) } }).success).toBe(false);
    expect(inboxFactInputSchema.safeParse({ ...fact, body: { ...fact.body, announcement_id: '' } }).success).toBe(false);
  });
});
