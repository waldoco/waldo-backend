import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { personView } from '../src/inbox/views';
import { claimStore } from '../src/memory/claims';
import { peopleLookup } from '../src/memory/people';
import { deepReadHandlers } from '../src/tools/live/deep-reads';

// Owner ruling, 30 November 2026 (CONTEXT_SWEEP N32): the person view matches through the People map and addresses, never a
// name substring ("Sam" must not pull in "Samsung"). A calendar title that names them is shown labelled, for the model to
// judge. Synthetic people and mail only.
const mail = (id: string, from: string, subject: string) => ({ dedupe_key: `mail:o@example.com:${id}`, occurred_at: 1, body: { kind: 'mail' as const, account: 'o@example.com', message_id: id, thread_id: `t-${id}`, history_id: '1', from, subject, labels: ['INBOX'], first_lines: '' } });
const event = (id: string, title: string) => ({ dedupe_key: `calendar:o@example.com:primary:${id}:1`, occurred_at: 1, body: { kind: 'calendar' as const, account: 'o@example.com', calendar_id: 'primary', event_id: id, change: 'created' as const, title, starts_at: '2026-12-02T09:00:00Z', ends_at: '2026-12-02T10:00:00Z' } });

describe('the person view', () => {
  it('takes mail by sender address, never by a name inside other words, and labels a calendar title that names them', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('person-view-matching')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(mail('m1', 'Sam Rao <sam@example.com>', 'Lunch?'));
      inbox.append(mail('m2', 'Samsung <promo@samsung.example>', 'Samsung review for Sam'));
      inbox.append(mail('m3', 'Mallory <mallory@example.net>', 'cc sam@example.com.evil.example'));
      inbox.append(event('e1', 'Lunch with Sam'));
      inbox.append(event('e2', 'Samsung launch'));
      const view = personView(inbox, { emails: ['sam@example.com'], names: ['Sam'] });
      expect(view.mail.map(fact => fact.body.kind === 'mail' && fact.body.message_id)).toEqual(['m1']);
      expect(view.calendar.map(entry => [entry.fact.body.kind === 'calendar' && entry.fact.body.event_id, entry.matched_by])).toEqual([['e1', 'name_in_title']]);
    });
  });

  it('finds a person through the People map by id, name or nickname, with their addresses', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('person-view-people')), async (_i, state) => {
      const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      claims.add({ kind: 'fact', text: 'Samantha Rao runs the design guild', source: 'stated', evidence: 'said so', origin: 'owner', source_ref: 'owner, app-1' }, '2026-11-30T00:00:00Z');
      const [ref] = claims.people.link(claims.lastClaimId(), [{ name: 'Samantha Rao', role: 'subject', addresses: ['sam@example.com'] }], '2026-11-30T00:00:00Z');
      state.storage.sql.exec("UPDATE entities SET aliases = '[\"Sam\"]' WHERE id = ?", ref!);
      const lookup = peopleLookup(state.storage.sql);
      expect(lookup({ person: ref! })).toEqual({ names: ['Samantha Rao', 'Sam'], emails: ['sam@example.com'] });
      expect(lookup({ name: 'sam' })).toEqual({ names: ['Samantha Rao', 'Sam'], emails: ['sam@example.com'] });
      expect(lookup({ name: 'Sa' })).toBeNull();
      expect(lookup({ person: 9_999 })).toBeNull();
    });
  });
});

describe('person_view', () => {
  it('adds what the People map holds for a person, and says when the map holds no such person', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('person-view-tool')), async (_i, state) => {
      const inbox = inboxStore(state.storage.sql);
      inbox.append(mail('m1', 'Samantha <sam@example.com>', 'Lunch?'));
      const people = (query: { person?: number; name?: string }) => query.person === 7 || query.name === 'Sam' ? { names: ['Samantha Rao', 'Sam'], emails: ['sam@example.com'] } : null;
      const tool = deepReadHandlers(() => inbox, { timezone: 'UTC', now: () => new Date() }, {} as never, people).find(t => t.name === 'person_view') as unknown as { handle(args: unknown): Promise<{ ok: boolean; data?: { mail: { body: { message_id: string } }[] } }> };
      expect((await tool.handle({ emails: [], person: 7, max: 20 })).data!.mail.map(fact => fact.body.message_id)).toEqual(['m1']);
      expect((await tool.handle({ emails: [], name: 'Sam', max: 20 })).data!.mail.map(fact => fact.body.message_id)).toEqual(['m1']);
      expect(await tool.handle({ emails: [], person: 8, max: 20 })).toMatchObject({ ok: false, code: 'not_found' });
    });
  });
});
