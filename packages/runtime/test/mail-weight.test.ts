import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { InboxFactInput, TaskResult } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';
import { mailWeightBook, MAIL_WEIGHT_KEPT_MS, weighMailHandler } from '../src/inbox/mail-weight';
import { claimStore } from '../src/memory/claims';
import { MEMORY_PASS_PROPOSAL } from '../src/memory/memory-pass';
import { memorySourcesApplier, memorySourcesBrief, startMemorySources } from '../src/memory/memory-sources';
import { jobBook } from '../src/tasks/jobs';

// Synthetic mail only: made-up senders, subjects and times. Weight's mail input is the model's estimate, in minutes, of the
// work a mail asks of the owner; code sums it and judges nothing.
const NOW = Date.parse('2026-11-30T09:00:00Z');
const HOUR = 3_600_000, DAY = 24 * HOUR;
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`mail-weight-${sequence++}`)), async (_i, state) => work(state));
const mail = (id: string, subject: string, at: number, account = 'owner@example.com'): InboxFactInput => ({ dedupe_key: `mail:${account}:${id}`, occurred_at: at,
  body: { kind: 'mail', account, message_id: id, thread_id: `t-${id}`, history_id: '1', from: 'Dana Okoye <dana@example.com>', subject, labels: ['INBOX'], first_lines: '' } });
const weigh = (over: Record<string, unknown> = {}) => ({ account: 'owner@example.com', message_id: 'm1', thread_id: 't-m1', received_at: NOW, minutes: 30, reason: 'Board asks for the deck by Friday', by: 'waldo' as const, ...over });

describe('the mail weight record', () => {
  it('keeps Waldo\'s estimate on the day the mail asks work on, revises it with history, and an owner\'s figure holds', async () => {
    await inDo(async state => {
      const book = mailWeightBook(state.storage.sql, () => NOW);
      expect(book.weigh(weigh(), 'Asia/Kolkata')).toBe('written');
      expect(book.weighed('owner@example.com', 'm1')).toMatchObject({ minutes: 30, day: '2026-11-30', by: 'waldo' });
      expect(book.weigh(weigh({ minutes: 60, due_at: Date.parse('2026-12-04T12:00:00Z') }), 'Asia/Kolkata')).toBe('written');
      expect(book.weighed('owner@example.com', 'm1')).toMatchObject({ minutes: 60, day: '2026-12-04' });
      expect(book.weigh(weigh({ minutes: 10, by: 'owner' }), 'Asia/Kolkata')).toBe('written');
      expect(book.weigh(weigh({ minutes: 90 }), 'Asia/Kolkata')).toBe('owner_holds');
      expect(book.weighed('owner@example.com', 'm1')).toMatchObject({ minutes: 10, by: 'owner' });
      expect(book.revisions('owner@example.com', 'm1').map(row => [row.minutes, row.by])).toEqual([[30, 'waldo'], [60, 'waldo'], [10, 'owner']]);
    });
  });

  it('sums minutes per local day, with a day nothing was weighed on absent rather than zero', async () => {
    await inDo(async state => {
      const book = mailWeightBook(state.storage.sql, () => NOW);
      book.weigh(weigh({ message_id: 'm1', minutes: 30 }), 'UTC');
      book.weigh(weigh({ message_id: 'm2', minutes: 45 }), 'UTC');
      book.weigh(weigh({ message_id: 'm3', minutes: 0, received_at: NOW - DAY }), 'UTC');
      expect(Object.fromEntries(book.minutesByDay('2026-11-28', '2026-11-30'))).toEqual({ '2026-11-29': 0, '2026-11-30': 75 });
    });
  });

  it('forgets a thread or an account whole, history included, and keeps ninety days', async () => {
    await inDo(async state => {
      const clock = { at: NOW };
      const book = mailWeightBook(state.storage.sql, () => clock.at);
      book.weigh(weigh({ message_id: 'm1', thread_id: 't-1' }), 'UTC');
      book.weigh(weigh({ message_id: 'm2', thread_id: 't-2' }), 'UTC');
      book.weigh(weigh({ message_id: 'm3', thread_id: 't-3', account: 'other@example.com' }), 'UTC');
      book.weigh(weigh({ message_id: 'm4', thread_id: 't-4', reason: 'Juniper wants the lease signed' }), 'UTC');
      book.weigh(weigh({ message_id: 'm4', thread_id: 't-4', reason: 'a lease to sign' }), 'UTC');
      book.forgetCarrying(text => text.includes('Juniper'));
      expect([book.weighed('owner@example.com', 'm4'), book.revisions('owner@example.com', 'm4')]).toEqual([null, []]);
      book.forgetThread('t-1');
      book.forgetAccount('other@example.com');
      expect([book.weighed('owner@example.com', 'm1'), book.weighed('other@example.com', 'm3'), book.revisions('owner@example.com', 'm1')]).toEqual([null, null, []]);
      expect(book.weighed('owner@example.com', 'm2')).not.toBeNull();
      clock.at = NOW + MAIL_WEIGHT_KEPT_MS + 1;
      book.prune();
      expect(book.weighed('owner@example.com', 'm2')).toBeNull();
    });
  });
});

describe('weigh_mail', () => {
  it('weighs a mail the inbox holds, refuses one it does not, and records the owner\'s figure only from their own words', async () => {
    await inDo(async state => {
      const inbox = inboxStore(state.storage.sql, () => NOW), book = mailWeightBook(state.storage.sql, () => NOW);
      inbox.append(mail('m1', 'Deck for the board', NOW - HOUR));
      inbox.append(mail('m10', 'Another', NOW - HOUR));
      const tool = weighMailHandler(book, inbox, { now: () => new Date(NOW), timezone: 'UTC' });
      const call = (args: Record<string, unknown>, ctx: Record<string, unknown> = {}) => tool.handle({ account: 'owner@example.com', message_id: 'm1', minutes: 45, reason: 'Board deck due Friday', ...args } as never, ctx as never);
      expect(await call({})).toMatchObject({ ok: true, data: { state: 'written', day: '2026-11-30', minutes: 45, by: 'waldo' } });
      expect(await call({ message_id: 'm9' })).toMatchObject({ ok: false, code: 'not_found' });
      // The model says the owner set it, on a turn whose words carry no such figure: it stays Waldo's estimate.
      expect(await call({ minutes: 20, owner_said: true }, { ownerMessage: { messageRef: 'app-1', receivedAt: NOW, words: 'that one is quick' } })).toMatchObject({ ok: true, data: { by: 'waldo', minutes: 20 } });
      expect(await call({ minutes: 20, owner_said: true }, { ownerMessage: { messageRef: 'app-2', receivedAt: NOW, words: 'it takes me 20 minutes, tops' } })).toMatchObject({ ok: true, data: { by: 'owner', minutes: 20 } });
      expect(await call({ minutes: 90 })).toMatchObject({ ok: true, data: { state: 'owner_holds', minutes: 20 } });
    });
  });
});

describe('the night weighs the day\'s mail the loop left', () => {
  it('names each mail by its number in the brief, weighs those the worker estimates, and leaves weighed, foreign and calendar entries alone', async () => {
    await inDo(async state => {
      const sql = state.storage.sql, kv = state.storage.kv;
      const inbox = inboxStore(sql, () => NOW - 2 * HOUR), claims = claimStore(sql, work => state.storage.transactionSync(work)), weights = mailWeightBook(sql, () => NOW);
      const first = inbox.append(mail('m1', 'Deck for the board', NOW - 2 * HOUR)).seq;
      const second = inbox.append(mail('m2', 'Lunch next week?', NOW - 2 * HOUR)).seq;
      const event = inbox.append({ dedupe_key: 'calendar:owner@example.com:primary:e1:1', occurred_at: NOW, body: { kind: 'calendar', account: 'owner@example.com', calendar_id: 'primary', event_id: 'e1', change: 'created', title: 'Offsite', starts_at: '2026-12-02T09:00:00Z', ends_at: '2026-12-02T10:00:00Z' } }).seq;
      weights.weigh(weigh({ message_id: 'm2', thread_id: 't-m2', minutes: 5 }), 'UTC');
      let n = 0;
      const book = jobBook(sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
      const made = startMemorySources({ book, kv, inbox, now: NOW, night: '2026-11-30', timezone: 'UTC', surface: 'app', held: [], heldText: () => false, people: false });
      if (made.code !== 'enqueued') throw new Error(made.code);
      const row = book.get(made.job.id)!;
      const brief = memorySourcesBrief({ inbox, held: () => () => false, timezone: 'UTC', visible: () => claims, health: true, people: false }, row);
      expect(brief).toContain(`#${first} `);
      const applier = memorySourcesApplier({ claims, kv, inbox, held: () => () => false, timezone: 'UTC', now: () => NOW, transaction: work => state.storage.transactionSync(work), health: () => true, people: () => false,
        weights, after: () => undefined, log: () => undefined });
      const result = { status: 'done', summary: 'Read the mail.', findings: [], left: [], proposals: [{ tool: MEMORY_PASS_PROPOSAL, args: { add: [], weigh: [
        { fact: first, minutes: 60, reason: 'Board deck, due Friday' }, { fact: second, minutes: 120, reason: 'x' }, { fact: event, minutes: 30, reason: 'x' }, { fact: 9_999, minutes: 30, reason: 'x' }, { fact: first, minutes: 999, reason: 'x' },
      ] } }] } as unknown as TaskResult;
      await applier.apply(row, result, { trace: 't', current: async () => undefined, settle: () => undefined });
      expect(weights.weighed('owner@example.com', 'm1')).toMatchObject({ minutes: 60, by: 'waldo', reason: 'Board deck, due Friday' });
      expect(weights.weighed('owner@example.com', 'm2')).toMatchObject({ minutes: 5 });
      expect(Object.fromEntries(weights.minutesByDay('2026-11-30', '2026-11-30'))).toEqual({ '2026-11-30': 65 });
    });
  });
});
