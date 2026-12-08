import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { applyIngress } from '../src/ingress/convert';
import type { IngressMessage } from '../src/ingress/queue';
import { inboxStore } from '../src/inbox/store';
import { seedGoogleContacts } from '../src/inbox/people-seed';
import { weatherFact } from '../src/inbox/weather';
import type { MailCursor } from '../src/inbox/mail';
import { loopInboxPort } from '../src/inbox/loop-port';
import { mailFactOf } from '../src/inbox/mail-weight';
import { readThreadArgsSchema } from '@waldo/contracts';

const msg = (source: IngressMessage['source'], payload: Record<string, unknown>, n = 1): IngressMessage => ({ v: 1, trace_id: `trace-000${n}`, do_name: 'o1', source, dedupe_key: `k${n}`, received_at: 1, payload });

describe('ingress converters', () => {
  it('turns each source into facts or hands it to its owner path', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('ingress-convert'));
    await runInDurableObject(stub, async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      const cursors = new Map<string, MailCursor>([['a@example.com', { history_id: '100' }]]);
      const tokens = new Map<string, string>();
      const handed: string[] = [];
      const google = {
        mailFactsPage: async () => ({ state: 'page' as const, items: [{ id: 'm1', thread_id: 't1', from: 'b@example.com', subject: 'Hi', snippet: 'x', at: '2026-11-29T00:00:00Z', labels: ['INBOX'], history_id: '101' }], states: [{ message_id: 'm0', thread_id: 't0', change: 'archived' as const, history_id: '101' }], next_page_token: null, history_id: '102' }),
        calendarDelta: async () => ({ state: 'delta' as const, sync_token: 's2', events: [{ id: 'e1', etag: '"1"', status: 'confirmed', title: 'Physio', start: '2026-11-30T10:00:00Z', end: '2026-11-30T11:00:00Z', all_day: false, created: '' }] }),
      };
      tokens.set('a@example.com|primary', 's1');
      const deps = {
        inbox, google: async (account: string) => account === 'a@example.com' ? google : null,
        mailCursors: { get: (a: string) => cursors.get(a) ?? null, set: (a: string, c: MailCursor) => { cursors.set(a, c); } },
        calendarTokens: { get: (a: string, c: string) => tokens.get(`${a}|${c}`) ?? null, set: (a: string, c: string, t: string) => { tokens.set(`${a}|${c}`, t); } },
        mailBaseline: async () => '1', calendarFrom: () => 0, calendarChannel: (id: string) => id === 'ch-1' ? { account: 'a@example.com', calendarId: 'primary' } : null,
        admitWhatsApp: async (p: { subject: string }) => { handed.push(`wa:${p.subject}`); }, admitIMessageTurn: async () => { handed.push('im'); },
        admitAgentMail: async (d: Record<string, unknown>) => { handed.push(`mail:${d.handle}`); }, healthSamples: async (n: { cause: string }) => { handed.push(`health:${n.cause}`); },
      };
      const outcome = await applyIngress([
        msg('gmail', { account: 'a@example.com', history_id: '102' }, 1),
        msg('gcal', { channel_id: 'ch-1', message_number: 3 }, 2),
        msg('whatsapp', { subject: 'wa-subject', origin: 'https://w.test', value: { messages: [{ id: 'wamid.1', type: 'text', text: { body: 'hi' } }, { id: 'wamid.2', type: 'reaction', reaction: { message_id: 'wamid.waldo', emoji: '👍' } }] } }, 3),
        msg('imessage', { kind: 'reaction', reaction_id: 'r1', target_id: 'waldo-7', emoji: 'love', removed: false }, 4),
        msg('imessage', { kind: 'turn', handoff: { dedupKey: 'x' } }, 9),
        msg('health', { cause: 'readings', woke: true, workout: false }, 10),
        msg('app', { event_id: 'event-00001', device_id: 'device-0001', at: 7, body: { kind: 'health_landed', source: 'healthkit', day: '2026-11-29', signals: ['sleep'] } }, 5),
        msg('app', { event_id: 'event-00002', device_id: 'device-0001', at: 7, body: { kind: 'mail', nope: 1 } }, 6),
        msg('inbound_email', { handle: 'ana@waldo.test', message_id: '<x@y>', from: 'z@example.com', subject: 'S', first_lines: 'L', at: 8, delivery: { handle: 'ana', raw_b64: '' } }, 7),
        msg('gmail', { account: 'gone@example.com', history_id: '1' }, 8),
      ], deps);
      // Inbound mail is handed to the owner's admission only; its pointer fact is written when the owner hands it to the loop.
      expect(outcome).toEqual({ facts: 6, handed: 4, skipped: 2 });
      expect(inbox.listSince(0, 20).facts.map(f => f.body?.kind)).toEqual(['mail', 'mail_state', 'calendar', 'reaction', 'reaction', 'health_landed']);
      expect(handed).toEqual(['wa:wa-subject', 'im', 'health:readings', 'mail:ana']);
      expect([cursors.get('a@example.com'), tokens.get('a@example.com|primary')]).toEqual([{ history_id: '102' }, 's2']);
    });
  });

  it('a mail push named by its connection id writes mail facts whose read the tools take: the account address, cursors kept per connection', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('ingress-convert-connection'));
    await runInDurableObject(stub, async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      const connection = '0b7c9a52-6f1d-4c3e-9a8b-2d4e6f8a0c1e';
      const cursors = new Map<string, MailCursor>([[connection, { history_id: '100' }]]);
      const tokens = new Map<string, string>([[`${connection}|primary`, 's1']]);
      const google = {
        account: { connection_id: connection, email: 'A@example.com' },
        mailFactsPage: async () => ({ state: 'page' as const, items: [{ id: 'm1', thread_id: 't1', from: 'b@example.com', subject: 'Hi', snippet: 'x', at: '2026-11-29T00:00:00Z', labels: ['INBOX'], history_id: '101' }], states: [{ message_id: 'm0', thread_id: 't0', change: 'archived' as const, history_id: '101' }], next_page_token: null, history_id: '102' }),
        calendarDelta: async () => ({ state: 'delta' as const, sync_token: 's2', events: [{ id: 'e1', etag: '"1"', status: 'confirmed', title: 'Physio', start: '2026-11-30T10:00:00Z', end: '2026-11-30T11:00:00Z', all_day: false, created: '' }] }),
      };
      const unused = async () => undefined;
      await applyIngress([msg('gmail', { account: connection, history_id: '102' }, 1), msg('gcal', { channel_id: 'ch-1', message_number: 3 }, 2)], {
        inbox, google: async (account: string) => account === connection ? google : null,
        mailCursors: { get: (a: string) => cursors.get(a) ?? null, set: (a: string, c: MailCursor) => { cursors.set(a, c); } },
        calendarTokens: { get: (a: string, c: string) => tokens.get(`${a}|${c}`) ?? null, set: (a: string, c: string, t: string) => { tokens.set(`${a}|${c}`, t); } },
        mailBaseline: async () => '1', calendarFrom: () => 0, calendarChannel: (id: string) => id === 'ch-1' ? { account: connection, calendarId: 'primary' } : null,
        admitWhatsApp: unused, admitIMessageTurn: unused, admitAgentMail: unused, healthSamples: unused,
      });
      const seen = loopInboxPort(inbox).since(null, 20).facts;
      // Calendar facts keep the account as the push named it: Weight keys an event's versions on it (inbox/weight.ts).
      expect(seen.map(fact => [fact.kind, fact.source])).toEqual([['mail', 'a@example.com'], ['mail', 'a@example.com'], ['calendar', connection]]);
      expect(seen.filter(fact => fact.kind === 'mail').map(fact => fact.read_with).join('\n')).not.toContain(connection);
      expect(seen[0]!.read_with).toBe('read_thread {"thread_id":"t1","account":"a@example.com"}');
      expect(readThreadArgsSchema.safeParse(JSON.parse(seen[0]!.read_with!.slice('read_thread '.length))).success).toBe(true);
      expect([cursors.get(connection), tokens.get(`${connection}|primary`)]).toEqual([{ history_id: '102' }, 's2']);
      expect(mailFactOf(inbox, 'a@example.com', 'm1')?.body.thread_id).toBe('t1');
    });
  });

  it('seeds People from every page of Google contacts, and produces one weather fact a day', async () => {
    const delivered: string[] = [];
    const pages: Record<string, { contacts: { resource_name: string; name: string; emails: string[]; phones: string[] }[]; next: string | null }> = {
      first: { contacts: [{ resource_name: 'people/1', name: 'Ana', emails: ['ana@example.com'], phones: [] }], next: 'p2' },
      p2: { contacts: [{ resource_name: 'people/2', name: 'Bo', emails: [], phones: ['+1 555'] }], next: null },
    };
    expect(await seedGoogleContacts({ contactsPage: async (t?: string) => pages[t ?? 'first']! }, async (facts) => { delivered.push(...facts.map(f => f.dedupe_key.split(':')[2]!)); }, 1)).toBe(2);
    expect(delivered).toEqual(['people/1', 'people/2']);
    const fact = await weatherFact({ forecast: async () => ({ days: [{ date: '2026-11-29', condition: 'Clear', high_c: 31.4, low_c: 18.2, uv_max: 7, precipitation_chance: 0.1, sunset: '17:58' }], read_at: '' }) }, { cell: 'tek', place: 'Pune', timezone: 'Asia/Kolkata', now: Date.parse('2026-11-29T06:00:00Z') });
    expect(fact).toEqual({ dedupe_key: 'weather:pune:2026-11-29', occurred_at: Date.parse('2026-11-29T06:00:00Z'), body: { kind: 'weather', place: 'Pune', summary: 'Clear, 18–31°C, UV up to 7, 10% chance of rain, sunset 17:58', for_hour: '2026-11-29' } });
    expect(await weatherFact({ forecast: async () => null }, { cell: 'tek', place: 'Pune', timezone: 'UTC', now: 0 })).toBeNull();
  });
});
