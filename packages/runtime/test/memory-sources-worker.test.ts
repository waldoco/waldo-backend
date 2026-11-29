import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { InboxFactInput, TaskResult } from '@waldo/contracts';
import { claimStore } from '../src/memory/claims';
import { MEMORY_PASS_PROPOSAL } from '../src/memory/memory-pass';
import { MEMORY_SOURCES_THROUGH_KEY, memorySourcesApplier, startMemorySources } from '../src/memory/memory-sources';
import { memoryBriefFor } from '../src/memory/worker-brief';
import { onboardingFact } from '../src/inbox/onboarding';
import { inboxStore } from '../src/inbox/store';
import { jobBook } from '../src/tasks/jobs';
import { jobTools, MEMORY_SOURCES_ORIGIN, WEEKLY_REVIEW_READER } from '../src/tasks/profiles';

// Synthetic mail and calendar: made-up people, addresses and times.
const NOW = Date.parse('2026-11-30T03:00:00Z');
const HOUR = 3_600_000, DAY = 24 * HOUR;
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`memory-sources-worker-${sequence++}`)), async (_i, state) => work(state));
const mail = (id: string, from: string, subject: string, at: number): InboxFactInput => ({ dedupe_key: `mail:${id}`, occurred_at: at,
  body: { kind: 'mail', account: 'owner@example.com', message_id: id, thread_id: `t-${id}`, history_id: '1', from, subject, labels: ['INBOX'], first_lines: '' } });
const event = (id: string, title: string, at: number): InboxFactInput => ({ dedupe_key: `cal:${id}`, occurred_at: at,
  body: { kind: 'calendar', account: 'owner@example.com', calendar_id: 'primary', event_id: id, change: 'created', title, starts_at: '2026-12-02T09:00:00Z', ends_at: '2026-12-02T10:00:00Z' } });
const device = (id: string, at: number): InboxFactInput => ({ dedupe_key: `dev:${id}`, occurred_at: at, body: { kind: 'device', device_id: 'phone', event: 'zone_changed' } });
const add = (text: string, evidence: string, people?: unknown[]) => ({ kind: 'fact', text, source: 'inferred', evidence, touches_forgotten: false, aliases: [], aliases_touch_forgotten: false, area: 'work', evidence_refs: [], ...(people ? { people } : {}) });
const done = (args: unknown): TaskResult => ({ status: 'done', summary: 'Read the mail.', findings: [], proposals: [{ tool: MEMORY_PASS_PROPOSAL, args }], left: [] }) as unknown as TaskResult;
const io = { trace: 't', current: async () => undefined, settle: () => undefined };

const setup = (state: DurableObjectState, heldWords: string[] = [], people = false) => {
  const sql = state.storage.sql, kv = state.storage.kv;
  const clock = { at: NOW };
  const inbox = inboxStore(sql, () => clock.at);
  const claims = claimStore(sql, work => state.storage.transactionSync(work));
  let n = 0;
  const book = jobBook(sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const held = () => (text: string) => heldWords.some(word => text.includes(word));
  const after: boolean[] = [];
  const applier = memorySourcesApplier({ claims, kv, inbox, held, timezone: 'UTC', now: () => NOW, transaction: work => state.storage.transactionSync(work), health: () => true, people: () => people,
    after: more => { after.push(more); }, log: () => undefined });
  const start = (night = '2026-11-30') => startMemorySources({ book, kv, inbox, now: NOW, night, timezone: 'UTC', surface: 'app', held: [], heldText: held(), people });
  const brief = (row: Parameters<typeof memoryBriefFor>[2]) => memoryBriefFor({ claims: () => claims.claims(), visible: () => claims, memorySources: { inbox, held, timezone: 'UTC', visible: () => claims, health: true, people } }, '', row);
  return { clock, inbox, claims, book, kv, applier, start, brief, after };
};

describe('the night reads mail and calendar as a worker\'s add-only job', () => {
  it('starts at what arrived in the last day, names facts by sequence, and reads their words only in the per-attempt brief', async () => {
    await inDo(async state => {
      const { clock, inbox, book, start, brief } = setup(state);
      clock.at = NOW - 3 * DAY;
      inbox.append(mail('old', 'Backfill Sender <old@example.com>', 'An old backfilled newsletter', NOW - 40 * DAY));
      clock.at = NOW - 2 * HOUR;
      inbox.append(mail('m1', 'Dana Okoye <dana@bookclub.example>', 'Book club moves to Tuesdays', NOW - 2 * HOUR));
      inbox.append(device('d1', NOW - 2 * HOUR));
      inbox.append(event('e1', 'Quarterly planning offsite', NOW - HOUR));
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      expect(row.origin).toBe(MEMORY_SOURCES_ORIGIN);
      expect(jobTools(row)).toEqual(WEEKLY_REVIEW_READER);
      expect(row.brief_json).not.toContain('Book club');
      const text = brief(row);
      expect(text).toContain('Book club moves to Tuesdays');
      expect(text).toContain('Quarterly planning offsite');
      expect(text).not.toContain('backfilled');
    });
  });

  it('applies only the adds, each as untrusted outside content, moves the mark once, and records who was heard from', async () => {
    await inDo(async state => {
      const { inbox, book, kv, claims, applier, start, after } = setup(state, [], true);
      claims.add({ kind: 'fact', text: 'Book club meets on Mondays', source: 'inferred', evidence: 'chat' }, '2026-11-01T00:00:00.000Z');
      const old = claims.claims().find(claim => claim.text === 'Book club meets on Mondays')!;
      const seq = inbox.append(mail('m1', 'Dana Okoye <dana@bookclub.example>', 'Book club moves to Tuesdays', NOW - 2 * HOUR)).seq;
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      const result = done({ add: [add('Book club meets on Tuesdays now', 'Book club moves to Tuesdays', [{ ref: null, name: 'Dana Okoye', role: 'subject', relation: 'book club', addresses: ['dana@bookclub.example'] }])], retire: [{ id: old.id, evidence: 'x', replaced_by_text: null }],
        corrections: [{ old_id: old.id, kind: 'fact', text: 'Book club is cancelled', evidence: 'Book club moves to Tuesdays' }], dismiss: [old.id] });
      await applier.apply(row, result, io);
      const live = claims.claims('active').concat(claims.claims('untrusted'));
      expect(claims.claims().find(claim => claim.id === old.id)?.text).toBe('Book club meets on Mondays');
      const added = [...claims.claims(), ...claims.claims('untrusted')].find(claim => claim.text === 'Book club meets on Tuesdays now');
      expect(added?.origin).toBe('untrusted');
      expect(added?.source_ref).toContain('mail from Dana Okoye');
      expect(live.some(claim => claim.text === 'Book club is cancelled')).toBe(false);
      expect(kv.get(MEMORY_SOURCES_THROUGH_KEY)).toBe(seq);
      const [dana] = claims.people.all();
      expect(dana).toMatchObject({ name: 'Dana Okoye', last_contact_at: new Date(NOW - 2 * HOUR).toISOString(), last_contact_via: 'mail' });
      const count = [...claims.claims(), ...claims.claims('untrusted')].length;
      await applier.apply(row, result, io);
      expect([...claims.claims(), ...claims.claims('untrusted')]).toHaveLength(count);
      expect(after).toEqual([false, false]);
      expect(start()).toEqual({ code: 'quiet' });
    });
  });

  it('a fact a forget holds never reaches the worker or memory, and the mark passes it', async () => {
    await inDo(async state => {
      const { clock, inbox, book, kv, claims, applier, start, brief } = setup(state, ['Juniper']);
      clock.at = NOW - 2 * HOUR;
      const held = inbox.append(mail('m1', 'Juniper Lane <j@example.com>', 'Juniper says hi', NOW - 2 * HOUR)).seq;
      expect(start()).toEqual({ code: 'quiet' });
      expect(kv.get(MEMORY_SOURCES_THROUGH_KEY)).toBe(held);
      const kept = inbox.append(event('e1', 'Dentist checkup', NOW - HOUR)).seq;
      inbox.append(mail('m2', 'Juniper Lane <j@example.com>', 'Juniper again', NOW - HOUR));
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      expect(brief(row)).not.toContain('Juniper');
      await applier.apply(row, done({ add: [add('Owner has a dentist checkup', 'Dentist checkup')] }), io);
      expect([...claims.claims(), ...claims.claims('untrusted')].map(claim => claim.source_ref)).toEqual(['outside, calendar change, 2026-11-30']);
      expect(kv.get(MEMORY_SOURCES_THROUGH_KEY)).toBe(kept);
    });
  });

  it('passes over the first-connect backfill: a day with a backfill page and two live mails gives the worker only the two live mails', async () => {
    await inDo(async state => {
      const { clock, inbox, book, start } = setup(state);
      clock.at = NOW - 2 * HOUR;
      const trace = 'backfill-trace-0001';
      const backfill = [mail('b1', 'Old Colleague <old@example.com>', 'Backfilled thread one', NOW - 20 * DAY), mail('b2', 'Old Colleague <old@example.com>', 'Backfilled thread two', NOW - 10 * DAY)]
        .map(fact => inbox.append({ ...fact, trace_id: trace }).seq);
      inbox.append(onboardingFact('mail', 'owner@example.com:0', NOW - 2 * HOUR, { event: 'page', count: 2 }, trace));
      const live = [mail('m1', 'Dana Okoye <dana@bookclub.example>', 'Book club moves to Tuesdays', NOW - HOUR), mail('m2', 'Sam Lee <sam@family.example>', 'Dinner on Sunday', NOW - HOUR)]
        .map(fact => inbox.append({ ...fact, trace_id: `live-trace-${fact.dedupe_key.slice(5)}` }).seq);
      const made = start();
      if (made.code !== 'enqueued') throw new Error(made.code);
      expect(book.get(made.job.id)!.brief_json).not.toMatch(new RegExp(backfill.map(seq => `fact:${seq}"`).join('|')));
      expect(JSON.parse(book.get(made.job.id)!.brief_json).machine.refs).toEqual(live.map(seq => `fact:${seq}`));
    });
  });

  it('only other kinds of fact behind the mark: quiet, and the mark moves past them', async () => {
    await inDo(async state => {
      const { clock, inbox, kv, start } = setup(state);
      clock.at = NOW - HOUR;
      const last = [device('d1', NOW - HOUR), device('d2', NOW - HOUR)].map(fact => inbox.append(fact).seq).at(-1);
      expect(start()).toEqual({ code: 'quiet' });
      expect(kv.get(MEMORY_SOURCES_THROUGH_KEY)).toBe(last);
    });
  });
});
