import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { inboxStore } from '../src/inbox/store';
import { weeklyReviewItems } from '../src/memory/weekly-review';
import { messageOutcomes, ownerActs, replyPatternLine } from '../src/output/message-outcomes';
import { toldToday, type ToldTodayStore } from '../src/output/told-today';

const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 20, 9);
const store = <T>(name: string, work: (told: ToldTodayStore, sql: SqlStorage) => T) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(toldToday(state.storage.sql), state.storage.sql));
const sent = (told: ToldTodayStore, id: string, at: number) => told.recordWaldo({ id: `outbox:loop:${id}`, at, surface: 'whatsapp', kind: 'said', text: `Message ${id}`, providerIds: [`wamid.${id}`] });
const wrote = (sql: SqlStorage, at: number) => inboxStore(sql, () => at).append({ dedupe_key: `chat:${at}`, occurred_at: at, body: { kind: 'chat', surface: 'whatsapp', owner: 'On it', waldo: 'Good.', refs: ['1'] } });

describe('what came after each message Waldo sent first', () => {
  it('tells an answer, a look at the app, nothing, and a message still too new', () => store('outcomes-each', (told, sql) => {
    const inbox = inboxStore(sql);
    sent(told, 'chat', T0); wrote(sql, T0 + HOUR);
    sent(told, 'reaction', T0 + 24 * HOUR);
    told.recordOwner({ id: 'r', at: T0 + 40 * HOUR, surface: 'whatsapp', kind: 'reaction', text: '👍', refersTo: { providerId: 'wamid.reaction' } });
    sent(told, 'card', T0 + 48 * HOUR);
    inbox.append({ dedupe_key: 'approval:1', occurred_at: T0 + 49 * HOUR, body: { kind: 'approval', approval_id: 'a1', card: 'send_email', state: 'approved', summary: 'Send it' } });
    sent(told, 'expired', T0 + 72 * HOUR);
    inbox.append({ dedupe_key: 'approval:2', occurred_at: T0 + 73 * HOUR, body: { kind: 'approval', approval_id: 'a2', card: 'send_email', state: 'expired', summary: 'Send it' } });
    sent(told, 'opened', T0 + 96 * HOUR);
    inbox.append({ dedupe_key: 'open:1', occurred_at: T0 + 97 * HOUR, body: { kind: 'app_open', device_id: 'd1' } });
    sent(told, 'new', T0 + 120 * HOUR);
    const now = T0 + 121 * HOUR;
    expect(messageOutcomes(told.since(T0), ownerActs(sql, T0), now).map(message => message.outcome)).toEqual(['answered', 'answered', 'answered', 'nothing', 'opened', 'waiting']);
  }));

  it('counts one reply for the newest message before it, never for the whole day', () => store('outcomes-burst', (told, sql) => {
    sent(told, 'a', T0); sent(told, 'b', T0 + HOUR); sent(told, 'c', T0 + 2 * HOUR); wrote(sql, T0 + 3 * HOUR);
    expect(messageOutcomes(told.since(T0), ownerActs(sql, T0), T0 + 24 * HOUR).map(message => message.outcome)).toEqual(['nothing', 'nothing', 'answered']);
  }));

  it("leaves out replies in a chat and copies of a message: only what a run sent first counts", () => store('outcomes-own', (told) => {
    told.recordWaldo({ id: 'app:reply', at: T0, surface: 'app', kind: 'said', text: 'Sure.' });
    told.recordWaldo({ id: 'outbox:whatsapp-copy:x', at: T0, surface: 'whatsapp', kind: 'said', text: 'Copy' });
    expect(messageOutcomes(told.since(T0), [], T0 + 24 * HOUR)).toEqual([]);
    expect(replyPatternLine(told.since(T0), [], T0 + 24 * HOUR, 'UTC')).toBe('');
  }));

  it('shows a run how long the owner has been silent, in their own time zone, with no text of any message', () => store('outcomes-line', (told, sql) => {
    sent(told, 'a', T0); wrote(sql, T0 + HOUR);
    sent(told, 'b', T0 + 24 * HOUR); sent(told, 'c', T0 + 48 * HOUR);
    told.recordWaldo({ id: 'loop:beat:1:t1', at: T0 + 50 * HOUR, surface: null, kind: 'declined', text: 'Stayed quiet', reason: 'nothing new' });
    const line = replyPatternLine(told.since(T0), ownerActs(sql, T0), T0 + 72 * HOUR, 'Asia/Kolkata');
    expect(line).toContain('stayed quiet 1 time and sent 3 messages');
    expect(line).toContain('after 1 (sent 2026-12-20 14:30)');
    expect(line).toContain('No answer to the last 2, since 2026-12-21 14:30.');
    expect(line).not.toMatch(/Message [abc]|nothing new|On it/);
  }));
});

describe('the weekly review', () => {
  it('does not call a message unanswered when the owner wrote back in the chat', () => store('outcomes-review', (told, sql) => {
    sent(told, 'a', T0); wrote(sql, T0 + HOUR); sent(told, 'b', T0 + 24 * HOUR);
    const [answered, silent] = weeklyReviewItems(told.since(T0), T0 + 48 * HOUR, ownerActs(sql, T0));
    expect(answered!.detail).not.toContain('no response in 12 hours');
    expect(silent!.detail).toContain('no response in 12 hours');
  }));
});
