import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { IMessageFinalOutbox } from '../src/channels/imessage/final-outbox';
import { weeklyReviewItems } from '../src/memory/weekly-review';
import { messageDays } from '../src/observability/outcome-rollup';
import { messageOutcomes, replyPatternLine } from '../src/output/message-outcomes';
import { messageSight } from '../src/output/message-sight';
import { toldToday, type ToldTodayStore } from '../src/output/told-today';

const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 20, 9);
type Sight = ReturnType<typeof messageSight>;
const store = (name: string, work: (told: ToldTodayStore, sight: Sight, clock: { now: number }, storage: DurableObjectStorage) => void) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => {
    const clock = { now: T0 - HOUR }, sight = messageSight(state.storage, () => clock.now);
    sight.unseen([]);
    work(toldToday(state.storage.sql), sight, clock, state.storage);
  });
const inApp = (told: ToldTodayStore, id: string, at: number) => told.recordWaldo({ id: `outbox:loop:${id}`, at, surface: 'app', kind: 'said', text: `Message ${id}`, providerIds: [`row-${id}`] });

describe('whether a message could have been seen', () => {
  it('is unseen when only the app holds it, no notification was raised and the app stayed closed', () => store('sight-unseen', (told, sight, clock) => {
    inApp(told, 'a', T0); inApp(told, 'pushed', T0 + HOUR); inApp(told, 'c', T0 + 2 * HOUR);
    clock.now = T0 + HOUR; sight.pushed('row-pushed');
    clock.now = T0 + 24 * HOUR;
    expect([...sight.unseen(told.since(T0))]).toEqual(['outbox:loop:a', 'outbox:loop:c']);
  }));

  it('counts a chat it was sent to, or the copy a chat delivered', () => store('sight-chat', (told, sight, clock, storage) => {
    told.recordWaldo({ id: 'outbox:loop:direct', at: T0, surface: 'whatsapp', kind: 'said', text: 'Direct' });
    inApp(told, 'copied', T0); told.recordWaldo({ id: 'outbox:whatsapp-copy:loop:copied', at: T0 + 1000, surface: 'whatsapp', kind: 'said', text: 'Message copied' });
    inApp(told, 'late', T0); told.recordWaldo({ id: 'outbox:whatsapp-copy:loop:late', at: T0 + 40 * HOUR, surface: 'whatsapp', kind: 'said', text: 'Message late' });
    inApp(told, 'imessage', T0); inApp(told, 'refused', T0);
    const bridge = new IMessageFinalOutbox(storage, () => T0), target = { bridgeDoName: 'b', ownerDoName: 'o', subject: 's', revision: '1', bindingDigest: 'd' };
    const known = { version: 1, target: { bridgeId: 'b', accountId: 'a', chatGuid: 'c' } } as const;
    bridge.freezeProactive('imessage-copy:loop:imessage', 'wpc_1', target, 'x'); bridge.settle('proactive:imessage-copy:loop:imessage', 'wpc_1', { ...known, commandId: 'wpc_1', state: 'delivered', messageGuid: 'g', evidence: { kind: 'transport_delivery', reference: 'r' } });
    bridge.freezeProactive('imessage-copy:loop:refused', 'wpc_2', target, 'x'); bridge.settle('proactive:imessage-copy:loop:refused', 'wpc_2', { ...known, commandId: 'wpc_2', state: 'rejected', disposition: 'not_started', reason: 'offline' });
    clock.now = T0 + 48 * HOUR;
    expect([...sight.unseen(told.since(T0))].sort()).toEqual(['outbox:loop:late', 'outbox:loop:refused']);
  }));

  it('opening the app shows every message waiting there, and answers for the newest as opened', () => store('sight-opened', (told, sight, clock) => {
    inApp(told, 'a', T0); inApp(told, 'b', T0 + HOUR);
    clock.now = T0 + 2 * HOUR; sight.opened(told.since(0)); clock.now += 30_000; sight.opened(told.since(0));
    inApp(told, 'c', T0 + 3 * HOUR);
    clock.now = T0 + 24 * HOUR;
    const rows = told.since(T0);
    expect(sight.opens(T0)).toEqual([{ at: T0 + 2 * HOUR, kind: 'opened' }]);
    expect([...sight.unseen(rows)]).toEqual(['outbox:loop:c']);
    expect(messageOutcomes(rows, sight.opens(T0), clock.now, sight.unseen(rows))).toEqual([
      { at: T0, outcome: 'nothing', unseen: false }, { at: T0 + HOUR, outcome: 'opened', unseen: false }, { at: T0 + 3 * HOUR, outcome: 'nothing', unseen: true }]);
  }));

  it('says nothing about a message sent before this was recorded, or one whose surface is not known', () => store('sight-before', (told, sight, clock) => {
    inApp(told, 'old', T0 - 2 * HOUR);
    told.recordWaldo({ id: 'outbox:loop:elsewhere', at: T0, surface: null, kind: 'said', text: 'x' });
    clock.now = T0 + 24 * HOUR;
    expect(sight.unseen(told.since(0)).size).toBe(0);
  }));

  it('names the message the app wrote and the record it came from as one', () => store('sight-twin', (told, sight, clock) => {
    inApp(told, 'a', T0); told.recordWaldo({ id: 'app:row-a', at: T0, surface: 'app', kind: 'said', text: 'Message a', providerIds: ['row-a'] });
    told.recordWaldo({ id: 'outbox:whatsapp-copy:loop:a', at: T0 + 1000, surface: 'whatsapp', kind: 'said', text: 'Message a' });
    clock.now = T0 + 24 * HOUR;
    expect(sight.unseen(told.since(T0)).size).toBe(0);
  }));
});

describe('what is made of an unseen message', () => {
  const rowsOf = (told: ToldTodayStore) => { inApp(told, 'a', T0); told.recordWaldo({ id: 'outbox:loop:b', at: T0 + HOUR, surface: 'whatsapp', kind: 'said', text: 'Message b' }); return told.since(T0); };
  it('a run reads how many never reached the owner, apart from the ones they left unanswered', () => store('sight-line', (told, sight, clock) => {
    const rows = rowsOf(told); clock.now = T0 + 24 * HOUR;
    const line = replyPatternLine(rows, [], clock.now, 'UTC', sight.unseen(rows));
    expect(line).toMatch(/nothing shows after 2\b[^.]*\b1 of these/);
    expect(replyPatternLine(rows, [], clock.now, 'UTC')).not.toMatch(/of these/);
  }));
  it('the metric counts them inside the messages nothing shows after', () => store('sight-days', (told, sight, clock) => {
    const rows = rowsOf(told); clock.now = T0 + 24 * HOUR;
    expect(messageDays(messageOutcomes(rows, [], clock.now, sight.unseen(rows)))).toEqual([{ day: '2026-12-20', sent: 2, answered: 0, opened: 0, nothing: 2, waiting: 0, unseen: 1 }]);
  }));
  it('the weekly review does not read one as an owner who chose not to answer', () => store('sight-review', (told, sight, clock) => {
    const rows = rowsOf(told); clock.now = T0 + 24 * HOUR;
    const [unseen, ignored] = weeklyReviewItems(rows, clock.now, [], sight.unseen(rows));
    expect(unseen!.detail).not.toContain('no response in 12 hours');
    expect(unseen!.detail).toContain('had not seen it');
    expect(ignored!.detail).toContain('no response in 12 hours');
  }));
});
