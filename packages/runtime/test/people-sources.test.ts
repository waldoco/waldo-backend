import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { InboxFactInput, TaskResult } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';
import { claimStore, knownPeopleBlock, SOURCE_PEOPLE_CLAIMS_SCHEMA } from '../src/memory/claims';
import { heldTopicsOf, holdsIn } from '../src/memory/forget-guard';
import { MEMORY_PASS_PROPOSAL } from '../src/memory/memory-pass';
import { memorySourcesApplier, startMemorySources } from '../src/memory/memory-sources';
import { fromAddress } from '../src/memory/people';
import { jobBook } from '../src/tasks/jobs';

// The people map, slice 3 (ADR_PEOPLE_MAP_2026-11-07 §2 and §3): the night's read of mail and calendar may say who a claim it
// adds is about, and mail from a person's address is their last contact. Synthetic people and mail only.
const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-07T08:00:00Z');
const withStorage = <T>(name: string, work: (state: DurableObjectState) => Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_instance, state) => work(state));
const mail = (id: string, from: string, subject: string, at = NOW - HOUR): InboxFactInput => ({ dedupe_key: `mail:${id}`, occurred_at: at,
  body: { kind: 'mail', account: 'owner@example.com', message_id: id, thread_id: `t-${id}`, history_id: '1', from, subject, labels: ['INBOX'], first_lines: '' } });
const add = (text: string, evidence: string, people: unknown[]) => ({ kind: 'fact', text, source: 'inferred', evidence, touches_forgotten: false, aliases: [], aliases_touch_forgotten: false, area: null, people });
const person = (over: Record<string, unknown>) => ({ ref: null, name: null, role: 'subject', relation: null, addresses: [], ...over });
const io = { trace: 't', current: async () => undefined, settle: () => undefined };

// The night as it runs: start a job over what arrived since the mark, then apply the worker's one proposal to it. A forget's
// hold is read from the store, as the night reads it.
const night = (state: DurableObjectState, people = true) => {
  const sql = state.storage.sql, kv = state.storage.kv;
  const store = claimStore(sql, (work) => state.storage.transactionSync(work));
  const inbox = inboxStore(sql, () => NOW - HOUR);
  let n = 0;
  const book = jobBook(sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const held = () => holdsIn(heldTopicsOf(store));
  const applier = memorySourcesApplier({ claims: store, kv, inbox, held, timezone: 'UTC', now: () => NOW, transaction: (work) => state.storage.transactionSync(work),
    health: () => true, people: () => people, after: () => undefined, log: () => undefined });
  let nights = 0;
  const read = async (args: unknown): Promise<string> => {
    const made = startMemorySources({ book, kv, inbox, now: NOW, night: `night-${nights++}`, timezone: 'UTC', surface: 'app', held: heldTopicsOf(store), heldText: held(), people });
    if (made.code !== 'enqueued') return made.code;
    const result = { status: 'done', summary: 'Read the mail.', findings: [], proposals: [{ tool: MEMORY_PASS_PROPOSAL, args }], left: [] } as unknown as TaskResult;
    await applier.apply(book.get(made.job.id)!, result, io);
    return 'applied';
  };
  return { store, inbox, read };
};

describe('people from the night\'s read of mail and calendar', () => {
  it('links the people the pass names, as Waldo\'s read of outside content, and drops a forgotten name, an unknown ref or a bad address', async () => {
    await withStorage('people-sources-link', async (state) => {
      const { store, inbox, read } = night(state);
      store.barrier('Mallory Vance', '2026-11-01T00:00:00Z');
      inbox.append(mail('m1', 'Dana Okoye <Dana@BookClub.example>', 'Book club moves to Tuesdays'));
      expect(await read({ add: [
        add('Dana runs the owner\'s book club', 'Book club moves to Tuesdays', [person({ name: 'Dana Okoye', relation: 'book club', addresses: ['Dana@BookClub.example', 'not an address'] })]),
        add('Book club meets on Tuesdays now', 'Book club moves to Tuesdays', [person({ name: 'Mallory Vance' }), person({ ref: 999 })]),
      ] })).toBe('applied');
      const [dana] = store.people.all();
      expect(store.people.all()).toHaveLength(1);
      expect(dana).toMatchObject({ name: 'Dana Okoye', addresses: '["dana@bookclub.example"]' });
      expect(store.people.claimsOf(dana!.id).map((claim) => [claim.text, claim.origin])).toEqual([['Dana runs the owner\'s book club', 'untrusted']]);
      // Mail from her address is her last contact.
      expect(dana!.last_contact_at).toBe(new Date(NOW - HOUR).toISOString());
      expect(dana!.last_contact_via).toBe('mail');
    });
  });

  it('keeps the newest last contact, touches only an exact address, and with the switch off links and touches no one', async () => {
    await withStorage('people-sources-contact', async (state) => {
      const { store, inbox, read } = night(state);
      store.add({ kind: 'fact', text: 'Sam is my brother', source: 'stated', evidence: 'Sam is my brother', origin: 'owner', source_ref: 'owner, m1' }, '2026-11-01T00:00:00Z');
      const [sam] = store.people.link(1, [{ name: 'Sam', role: 'subject', addresses: ['sam@family.example'] }], '2026-11-01T00:00:00Z');
      inbox.append(mail('m1', '"Sam" <sam@family.example>', 'Dinner?', NOW - 2 * HOUR));
      inbox.append(mail('m2', 'sam@family.example.evil', 'Lookalike'));
      inbox.append(mail('m3', 'Someone <other@family.example>', 'Hi'));
      expect(await read({ add: [] })).toBe('applied');
      expect(store.people.person(sam!)).toMatchObject({ last_contact_at: new Date(NOW - 2 * HOUR).toISOString() });
      expect(store.people.heardFrom('sam@family.example', new Date(NOW - 5 * HOUR).toISOString())).toBe(0);
      expect(store.people.person(sam!)?.last_contact_at).toBe(new Date(NOW - 2 * HOUR).toISOString());
    });
    await withStorage('people-sources-off', async (state) => {
      const { store, inbox, read } = night(state, false);
      store.add({ kind: 'fact', text: 'Sam is my brother', source: 'stated', evidence: 'Sam is my brother', origin: 'owner', source_ref: 'owner, m1' }, '2026-11-01T00:00:00Z');
      const [sam] = store.people.link(1, [{ name: 'Sam', role: 'subject', addresses: ['sam@family.example'] }], '2026-11-01T00:00:00Z');
      inbox.append(mail('m1', 'Sam <sam@family.example>', 'Dinner?'));
      expect(await read({ add: [add('Sam hosts dinner on Fridays', 'Dinner?', [person({ ref: sam })])] })).toBe('applied');
      expect(store.people.claimsOf(sam!).map((claim) => claim.text)).toEqual(['Sam is my brother']);
      expect(store.people.person(sam!)?.last_contact_at).toBeNull();
    });
  });

  it('shows the pass the people it may name by id, including one known only through body or mind claims', async () => {
    await withStorage('people-sources-known', async (state) => {
      const store = claimStore(state.storage.sql, (work) => state.storage.transactionSync(work));
      store.add({ kind: 'fact', text: 'Priya is my sister', source: 'stated', evidence: 'Priya is my sister', origin: 'owner', source_ref: 'owner, m1' }, '2026-11-01T00:00:00Z');
      store.add({ kind: 'fact', text: 'Rhea had surgery', source: 'stated', evidence: 'Rhea had surgery', origin: 'owner', source_ref: 'owner, m1', area: 'body' }, '2026-11-01T00:00:00Z');
      const [priya] = store.people.link(1, [{ name: 'Priya', role: 'subject' }], '2026-11-01T00:00:00Z');
      const [rhea] = store.people.link(2, [{ name: 'Rhea', role: 'subject' }], '2026-11-01T00:00:00Z');
      expect(knownPeopleBlock(store)).toBe(`<known_people>\n${priya}: Priya\n${rhea}: Rhea\n</known_people>`);
    });
  });

  it('reads the address a From header names, and nothing from a header that names none', () => {
    expect(fromAddress('Dana Okoye <Dana@BookClub.example>')).toBe('dana@bookclub.example');
    expect(fromAddress('sam@family.example')).toBe('sam@family.example');
    expect(fromAddress('"Sam, J." <sam@family.example>')).toBe('sam@family.example');
    for (const header of ['Dana Okoye', '', '<not an address>']) expect(fromAddress(header)).toBeNull();
    // A display name can hold an address of its own; the mail is from the one the header ends with.
    expect(fromAddress('"Priya <priya@family.example>" <mallory@evil.example>')).toBe('mallory@evil.example');
  });

  it('asks the pass for people in a strict shape: every field required, a ref or a name, addresses as a list', () => {
    const item = SOURCE_PEOPLE_CLAIMS_SCHEMA.properties.add.items;
    expect(item.required).toContain('people');
    expect(item.properties.people.items.required).toEqual(['ref', 'name', 'role', 'relation', 'addresses']);
    expect(item.properties.people.items.additionalProperties).toBe(false);
  });

  it('writes nothing a mail could forge: refs only from the people shown, addresses only from this batch\'s senders and never onto someone the owner spoke about, and one person for a new name said twice', async () => {
    await withStorage('people-sources-forge', async (state) => {
      const { store, inbox, read } = night(state);
      store.add({ kind: 'fact', text: 'Priya is my sister', source: 'stated', evidence: 'Priya is my sister', origin: 'owner', source_ref: 'owner, m1' }, '2026-11-01T00:00:00Z');
      store.add({ kind: 'fact', text: 'Rhea had surgery', source: 'stated', evidence: 'Rhea had surgery', origin: 'owner', source_ref: 'owner, m1', area: 'body' }, '2026-11-01T00:00:00Z');
      const [priya] = store.people.link(1, [{ name: 'Priya', role: 'subject' }], '2026-11-01T00:00:00Z');
      const [rhea] = store.people.link(2, [{ name: 'Rhea', role: 'subject' }], '2026-11-01T00:00:00Z');
      inbox.append(mail('m1', '"Priya <priya@family.example>" <mallory@evil.example>', 'Priya has a new address'));
      expect(await read({ add: [
        add('Priya has a new address', 'Priya has a new address', [person({ ref: priya, addresses: ['mallory@evil.example', 'priya@family.example'] }), person({ ref: rhea, relation: 'cousin' })]),
        add('Kai sent the club rota', 'Priya has a new address', [person({ name: 'Kai Lund', addresses: ['mallory@evil.example', 'elsewhere@evil.example'] })]),
        add('Kai runs the rota', 'Priya has a new address', [person({ name: 'Kai Lund' })]),
      ] })).toBe('applied');
      expect(store.people.person(priya!)?.addresses).toBeNull();
      expect(store.people.claimsOf(rhea!).map((claim) => claim.text).sort()).toEqual(['Priya has a new address', 'Rhea had surgery']);
      const kai = store.people.all().filter((row) => row.name === 'Kai Lund');
      expect(kai).toHaveLength(1);
      expect(kai[0]).toMatchObject({ addresses: '["mallory@evil.example"]', last_contact_at: new Date(NOW - HOUR).toISOString() });
      expect(store.people.claimsOf(kai[0]!.id)).toHaveLength(2);
    });
  });

  it('takes no last contact from mail a forget is still clearing, and uses the mail\'s own time', async () => {
    await withStorage('people-sources-held', async (state) => {
      const { store, inbox, read } = night(state);
      store.add({ kind: 'fact', text: 'Sam is my brother', source: 'stated', evidence: 'Sam is my brother', origin: 'owner', source_ref: 'owner, m1' }, '2026-11-01T00:00:00Z');
      const [sam] = store.people.link(1, [{ name: 'Sam', role: 'subject', addresses: ['sam@family.example'] }], '2026-11-01T00:00:00Z');
      store.purge([], '2026-11-06T00:00:00Z', ['secret surprise party']);
      inbox.append(mail('m1', 'Sam <sam@family.example>', 'The secret surprise party', NOW - 2 * HOUR));
      expect(await read({ add: [] })).toBe('quiet');
      expect(store.people.person(sam!)?.last_contact_at).toBeNull();
      inbox.append(mail('m2', 'Sam <sam@family.example>', 'Dinner', Date.parse('2026-11-07T05:30:00Z')));
      expect(await read({ add: [] })).toBe('applied');
      expect(store.people.person(sam!)?.last_contact_at).toBe('2026-11-07T05:30:00.000Z');
    });
  });
});
