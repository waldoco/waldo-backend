import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxDedupeKey } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';
import { eventLog } from '../src/inbox/event-log';
import { deviceDay, personView, whatsNewSince } from '../src/inbox/views';
import { googleContactFacts, phoneContactFacts } from '../src/inbox/people-seed';
import { eraseOwnerEverywhere } from '../src/inbox/erase';
import { inboundEmailFact } from '../src/ingress/email';
import { backlogAlert, consumeDeadLetters, enqueueIngress, ingressPayload, type IngressMessage } from '../src/ingress/queue';
import { sweepDeadAlarms } from '../src/ingress/sweeper';
import { counter } from '../src/observability/counters';
import { rateLimited } from '../src/ingress/rate-limit';

const mail = (n: number, from: string, at: number) => ({ dedupe_key: `mail:o@example.com:m${n}`, occurred_at: at, body: { kind: 'mail' as const, account: 'o@example.com', message_id: `m${n}`, thread_id: `t${n}`, history_id: '1', from, subject: `s${n}`, labels: ['INBOX'], first_lines: '' } });

describe('inbox views, people seed and event log', () => {
  it('joins a person, reads a device day, pages what is new, and logs ordered events', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-ops'));
    await runInDurableObject(stub, async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      for (const f of phoneContactFacts([{ contact_ref: 'c1', display_name: 'Ana Test', phones: ['+1 555 0100'], emails: ['Ana@Example.com'] }], [], 1)) inbox.append(f);
      expect(googleContactFacts([{ resource_name: 'people/1', name: 'Ana Test', emails: ['ana@example.com'], phones: [] }], 1).map(f => inbox.append(f).state)).toEqual(['inserted']);
      expect(phoneContactFacts([{ contact_ref: 'c1', display_name: 'Ana Test', phones: ['+1 555 0100'], emails: ['Ana@Example.com'] }], [], 2).map(f => inbox.append(f).state)).toEqual(['duplicate']);
      inbox.append(mail(1, 'Ana <ana@example.com>', Date.parse('2026-11-29T09:00:00Z')));
      inbox.append(mail(2, 'Bo <bo@example.com>', Date.parse('2026-11-29T09:05:00Z')));
      inbox.append({ dedupe_key: inboxDedupeKey.weather('pune', '2026-11-29T10'), occurred_at: Date.parse('2026-11-29T04:00:00Z'), body: { kind: 'weather', place: 'Pune', summary: 'Clear, warm', for_hour: '2026-11-29T10' } });
      inbox.append({ dedupe_key: 'loc:1', occurred_at: Date.parse('2026-11-28T20:00:00Z'), body: { kind: 'location', place: 'Gym', change: 'arrived' } });
      const ana = personView(inbox, { emails: ['ana@example.com'], names: ['Ana Test'] });
      expect([ana.contacts.length, ana.mail.map(f => f.body.kind === 'mail' && f.body.message_id)]).toEqual([2, ['m1']]);
      const day = deviceDay(inbox, '2026-11-29', 'Asia/Kolkata');
      expect([day.weather.length, day.places.length]).toEqual([1, 1]);
      expect(deviceDay(inbox, '2026-11-29', 'UTC').places.length).toBe(0);
      const first = whatsNewSince(inbox, 0, ['mail'], 1);
      expect(first.facts.map(f => f.seq)).toEqual([3]);
      expect(whatsNewSince(inbox, first.next!, ['mail'], 5).facts.map(f => f.seq)).toEqual([4]);
      const log = eventLog(state.storage.sql);
      log.record({ trace_id: 'trace-1', stage: 'webhook', source: 'gmail', ref: 'history:200' });
      log.record({ trace_id: 'trace-1', stage: 'fact', source: 'gmail', ref: 'fact:3' });
      expect(log.record({ stage: 'webhook', source: 'Gmail Inbox!' })).toBeNull();
      expect(log.record({ stage: 'webhook', source: 'gmail', ref: 'hrv 42 ms' })).toBeNull();
      expect(log.trace('trace-1').map(e => e.stage)).toEqual(['webhook', 'fact']);
      expect(log.since(0, 10)).toHaveLength(2);
      const deleted: string[][] = [];
      const outcome = await eraseOwnerEverywhere({ doName: 'owner/1', inbox, events: log,
        r2: { list: async (prefix, cursor) => cursor ? { keys: [`${prefix}b`] } : { keys: [`${prefix}a`], cursor: 'c' }, delete: async (keys) => { deleted.push([...keys]); } },
        supabase: async () => { throw new Error('down'); }, workflows: { ids: async () => ['w1'], terminate: async () => { throw new Error('instance.not_found'); } } });
      expect(outcome).toEqual({ inbox: 'done', event_log: 'done', r2_ingress: 'done', r2_deadletter: 'done', supabase: 'failed', workflows: 'done' });
      expect(deleted.flat()).toEqual(['ingress/owner%2F1/a', 'ingress/owner%2F1/b', 'deadletter/owner%2F1/a', 'deadletter/owner%2F1/b']);
      expect(inbox.latest() === 0 || inbox.listSince(0, 10).facts.length === 0).toBe(true);
    });
  });
});

describe('ingress operations', () => {
  it('spills a large payload to R2, reads it back, and refuses a foreign key', async () => {
    const store = new Map<string, string>(), sent: IngressMessage[] = [];
    const spill = { put: async (k: string, b: string) => { store.set(k, b); }, get: async (k: string) => store.get(k) ?? null, delete: async () => undefined };
    const out = await enqueueIngress({ send: async (b) => { sent.push(b); } }, { do_name: 'o1', source: 'whatsapp', dedupe_key: 'wa:1', received_at: 1, payload: { text: 'x'.repeat(130_000) } }, spill);
    expect(out.state).toBe('queued');
    expect(Object.keys(sent[0]!.payload)).toEqual(['r2_key']);
    expect(((await ingressPayload(sent[0]!, spill)).text as string).length).toBe(130_000);
    await expect(ingressPayload({ ...sent[0]!, do_name: 'o2' }, spill)).rejects.toThrow();
  });

  it('keeps dead letters for replay with an alert, flags backlog, sweeps dead alarms, counts with closed labels, and rate-limits', async () => {
    const kept: string[] = [], alerts: unknown[] = [], acked: string[] = [];
    const body = { v: 1, trace_id: 'trace-0009', do_name: 'o1', source: 'gcal', dedupe_key: 'k', received_at: 1, payload: {} };
    expect(await consumeDeadLetters({ messages: [{ id: 'q9', body, attempts: 6, ack: () => acked.push('q9'), retry: () => undefined }] }, { put: async (k) => { kept.push(k); } }, l => alerts.push(l))).toBe(1);
    expect([kept, acked, alerts]).toEqual([['deadletter/o1/q9.json'], ['q9'], [{ event: 'ingress_dlq', source: 'gcal', trace_id: 'trace-0009' }]]);
    expect([backlogAlert(null), backlogAlert(60_000), backlogAlert(3_600_000)]).toEqual([false, false, true]);
    const poked: string[] = [];
    expect(await sweepDeadAlarms({ owners: async () => [{ do_name: 'a', heartbeat: 0 }, { do_name: 'b', heartbeat: 9_000_000 }, { do_name: 'c', heartbeat: null }], poke: async (d) => { poked.push(d); }, now: () => 9_000_000 })).toEqual({ checked: 3, poked: 2, failed: 0 });
    expect(poked).toEqual(['a', 'c']);
    const points: unknown[] = [];
    const count = counter({ writeDataPoint: (p) => points.push(p) });
    count('fact_appended', 'gmail'); count('nope' as never, 'gmail'); count('fact_appended', 'owner-1' as never);
    expect(points).toEqual([{ blobs: ['fact_appended', 'gmail'], doubles: [1], indexes: ['fact_appended'] }]);
    expect(await rateLimited({ limit: async () => ({ success: true }) }, 'contacts_upload', 'o1')).toBeNull();
    expect((await rateLimited({ limit: async () => { throw new Error('x'); } }, 'location_upload', 'o1'))!.status).toBe(429);
  });

  it('maps mail to the Waldo address to a pointer fact: sender, time and its inbox row, never its subject or words', () => {
    const fact = inboundEmailFact({ handle: 'ana', rowId: 'mail-1', from: 'x@example.com', admittedAt: 5 });
    expect(fact).toEqual({ dedupe_key: 'mail:ana:inbound:mail-1', occurred_at: 5,
      body: { kind: 'mail', account: 'ana', message_id: 'inbound:mail-1', thread_id: 'inbound:mail-1', history_id: '0', from: 'x@example.com', subject: '', labels: ['WALDO_INBOUND'], first_lines: '' } });
  });
});
