import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { feedbackOn, IGNORED_AFTER_MS, TOLD_KEPT_MS, toldToday, toldTodaySection } from '../src/output/told-today';
import { PARTLY_SENT, toldFromSettled } from '../src/output/outbox-told';
import type { FinalRecord } from '../src/channels/telegram-final-outbox';

const T0 = Date.UTC(2026, 10, 29, 8, 0, 0);
const inDo = (name: string, work: (sql: SqlStorage) => void) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(state.storage.sql));

describe('told-today record', () => {
  it('records what Waldo said and did and what the owner said back, once per id, read as the owner\'s day', async () => {
    await inDo('told-basic', sql => {
      const told = toldToday(sql);
      expect(told.recordWaldo({ id: 'outbox:a', at: T0, surface: 'whatsapp', kind: 'said', text: 'Your 10:00 moved to 11:00.', providerIds: ['wamid.A'] })).toBe(true);
      expect(told.recordWaldo({ id: 'outbox:a', at: T0, surface: 'whatsapp', kind: 'said', text: 'Your 10:00 moved to 11:00.' })).toBe(false);
      told.recordWaldo({ id: 'act:1', at: T0 + 60_000, surface: null, kind: 'did', text: 'Archived 3 newsletters', undoRef: 'undo:1', undoUntil: T0 + 86_400_000 });
      told.recordWaldo({ id: 'act:2', at: T0 + 120_000, surface: null, kind: 'declined', text: 'reply to the recruiter', reason: 'the owner said to leave recruiters' });
      told.recordOwner({ id: 'wa:react:1', at: T0 + 180_000, surface: 'whatsapp', kind: 'reaction', text: '👍', refersTo: { providerId: 'wamid.A' } });
      told.recordOwner({ id: 'wa:react:2', at: T0 + 190_000, surface: 'whatsapp', kind: 'reaction', text: '👍', refersTo: { providerId: 'wamid.unknown' } });
      const day = told.readDay(T0 + 200_000, 'Asia/Kolkata');
      expect(day.map(r => [r.id, r.kind, r.refersTo])).toEqual([['outbox:a', 'said', null], ['act:1', 'did', null], ['act:2', 'declined', null], ['wa:react:1', 'reaction', 'outbox:a'], ['wa:react:2', 'reaction', null]]);
      const section = toldTodaySection(day, 'Asia/Kolkata');
      // The section carries each fact the run needs (local time, surface, the words, what a reaction was to, why Waldo declined),
      // in whatever phrasing; it is the model's context, not a fixed line.
      const lines = section.split('\n');
      const said = lines.find(line => line.includes('Your 10:00 moved to 11:00.'))!;
      expect(said).toMatch(/13:30/); expect(said).toMatch(/WhatsApp/);
      const reacted = lines.find(line => line.includes('👍') && line.includes('13:30'));
      expect(reacted).toBeDefined();
      expect(lines.some(line => line.includes('reply to the recruiter') && line.includes('the owner said to leave recruiters'))).toBe(true);
    });
  });
  it('keeps what Waldo said whole, however long it ran', async () => {
    await inDo('told-long', sql => {
      const told = toldToday(sql);
      const long = `${'A long report, line by line. '.repeat(1_000)}The last line.`;
      told.recordWaldo({ id: 'outbox:long', at: T0, surface: 'app', kind: 'said', text: long });
      expect(told.readDay(T0 + 1_000, 'Asia/Kolkata')[0]!.text).toBe(long);
    });
  });
  it('a day ends at the owner\'s local midnight, not UTC', async () => {
    await inDo('told-day', sql => {
      const told = toldToday(sql);
      const lateUtc = Date.UTC(2026, 10, 28, 19, 0, 0); // 00:30 on 29 Nov in Kolkata
      told.recordWaldo({ id: 'x', at: lateUtc, surface: 'app', kind: 'said', text: 'night' });
      expect(told.readDay(T0, 'Asia/Kolkata').map(r => r.id)).toEqual(['x']);
      expect(told.readDay(T0, 'America/New_York').map(r => r.id)).toEqual([]);
    });
  });
  it('rejects an owner row dressed as Waldo\'s and a declined row with no reason', async () => {
    await inDo('told-checks', sql => {
      const told = toldToday(sql);
      expect(() => told.recordWaldo({ id: 'r', at: T0, surface: 'app', kind: 'reply' as never, text: 'x' })).toThrow();
      expect(() => told.recordWaldo({ id: 'd', at: T0, surface: null, kind: 'declined', text: 'x' })).toThrow();
      expect(() => told.recordWaldo({ id: 'n', at: Number.NaN, surface: null, kind: 'said', text: 'x' })).toThrow('time');
    });
  });
  it('a forget deletes every row carrying the forgotten text; prune keeps eight days', async () => {
    await inDo('told-forget', sql => {
      const told = toldToday(sql);
      told.recordWaldo({ id: 'a', at: T0, surface: 'app', kind: 'said', text: 'Call Priya Marsh about the lease' });
      told.recordWaldo({ id: 'b', at: T0, surface: 'app', kind: 'declined', text: 'a reply', reason: 'Priya Marsh asked for quiet' });
      told.recordWaldo({ id: 'c', at: T0 - TOLD_KEPT_MS - 1, surface: 'app', kind: 'said', text: 'old' });
      expect(told.forget(['priya marsh'])).toBe(2);
      expect(told.prune(T0)).toBe(1);
      expect(JSON.stringify(sql.exec('SELECT * FROM told_today').toArray())).not.toMatch(/Priya|old/);
    });
  });
  it('feedback: reactions, edits, undo and replies attach to their message; silence past the window counts as ignored', async () => {
    await inDo('told-feedback', sql => {
      const told = toldToday(sql);
      told.recordWaldo({ id: 'm1', at: T0, surface: 'imessage', kind: 'said', text: 'Brief' });
      told.recordWaldo({ id: 'm2', at: T0 + 1, surface: 'app', kind: 'said', text: 'Nudge' });
      told.recordWaldo({ id: 'act', at: T0 + 2, surface: null, kind: 'did', text: 'Moved focus block' });
      told.recordOwner({ id: 'o1', at: T0 + IGNORED_AFTER_MS + 10, surface: 'imessage', kind: 'reaction', text: '❤️', refersTo: { toldId: 'm1' } });
      told.recordOwner({ id: 'o2', at: T0 + IGNORED_AFTER_MS + 20, surface: 'app', kind: 'undo', text: 'undo', refersTo: { toldId: 'act' } });
      const fb = feedbackOn(told.since(T0), T0 + 2 * IGNORED_AFTER_MS, []);
      expect(fb.map(f => [f.toldId, f.reactions, f.undone, f.ignored])).toEqual([['m1', ['❤️'], false, true], ['m2', [], false, true], ['act', [], true, false]]);
    });
  });
  it('an outbox record that ended delivered becomes one said row with its provider ids; others are not told', () => {
    const base = { id: 'r1', trace: 't', payload: { chat_id: 1, text: 'hi' }, digest: 'd', ownerSubject: '1', doName: 'o', dueAt: 0, createdAt: T0, attempts: 1 } as const;
    expect(toldFromSettled({ ...base, status: 'blocked' } as FinalRecord, 'app')).toBeNull();
    expect(toldFromSettled({ ...base, status: 'delivered', deliveredAt: T0 + 5, parts: [{ text: 'one' }, { text: 'two' }], providerMessageIds: ['wamid.1', null] } as FinalRecord, 'whatsapp'))
      .toEqual({ id: 'outbox:r1', at: T0 + 5, surface: 'whatsapp', kind: 'said', text: 'one\ntwo', providerIds: ['wamid.1'] });
  });
  it('a message that went out only partly is told as the parts that reached the owner, marked partly sent', () => {
    const base = { id: 'r2', trace: 't', payload: { chat_id: 1, text: 'one\ntwo\nthree' }, digest: 'd', ownerSubject: '1', doName: 'o', dueAt: 0, createdAt: T0, attempts: 2,
      parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] };
    // iMessage reports arrival per part: only the parts it said arrived count, wherever they sit.
    expect(toldFromSettled({ ...base, status: 'blocked', failure: 'provider_failed', arrived: [true, false, true], deliveredParts: 3,
      providerMessageIds: ['im.1', 'im.2', 'im.3'] } as FinalRecord, 'imessage'))
      .toEqual({ id: 'outbox:r2', at: T0, surface: 'imessage', kind: 'said', text: 'one\nthree', providerIds: ['im.1', 'im.3'], reason: PARTLY_SENT });
    // WhatsApp reports arrival too: a part Meta took and then failed (131042) never reached the owner, so a message Meta
    // failed whole is not told, though every part was taken; one whose first part arrived is told as that part.
    const whatsapp = { ...base, arrivalBy: T0 + 86_400_000, deliveredParts: 3, providerMessageIds: ['wamid.1', 'wamid.2', 'wamid.3'] };
    expect(toldFromSettled({ ...whatsapp, status: 'blocked', reason: 'provider_failed', failure: 'whatsapp_payment_required' } as FinalRecord, 'whatsapp')).toBeNull();
    expect(toldFromSettled({ ...whatsapp, status: 'blocked', reason: 'provider_failed', failure: 'whatsapp_payment_required', arrived: [true, false, false] } as FinalRecord, 'whatsapp'))
      .toEqual({ id: 'outbox:r2', at: T0, surface: 'whatsapp', kind: 'said', text: 'one', providerIds: ['wamid.1'], reason: PARTLY_SENT });
    // Telegram delivers a part when it takes it: the parts it took count, and the tail it never took does not.
    expect(toldFromSettled({ ...base, status: 'quarantined', deliveredParts: 1, messageId: 41 } as FinalRecord, 'telegram'))
      .toEqual({ id: 'outbox:r2', at: T0, surface: 'telegram', kind: 'said', text: 'one', providerIds: [], reason: PARTLY_SENT });
    expect(toldFromSettled({ ...base, status: 'blocked', deliveredParts: 0 } as FinalRecord, 'telegram')).toBeNull();
    // Parts held in a surface's custody did not reach the owner.
    expect(toldFromSettled({ ...base, status: 'blocked', reason: 'surface_held', deliveredParts: 3 } as FinalRecord, 'whatsapp')).toBeNull();
    expect(toldFromSettled({ ...base, status: 'blocked', arrived: [false, false, false] } as FinalRecord, 'imessage')).toBeNull();
    expect(toldFromSettled({ ...base, status: 'attempting', deliveredParts: 1 } as FinalRecord, 'whatsapp')).toBeNull();
  });
});
