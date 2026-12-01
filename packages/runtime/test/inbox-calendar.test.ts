import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { CalendarDelta, CalendarDeltaEvent } from '../src/connectors/google';
import { ingestCalendar } from '../src/inbox/calendar';
import { loopInboxPort } from '../src/inbox/loop-port';
import { inboxStore } from '../src/inbox/store';

const event = (id: string, etag: string, status = 'confirmed') => ({ id, etag, status, title: `Meeting ${id}`, start: '2026-11-30T10:00:00Z', end: '2026-11-30T11:00:00Z', all_day: false, created: '2026-11-29T00:00:00Z' }) as CalendarDeltaEvent;

describe('calendar facts', () => {
  it('writes each event version once, moves the token after a full read, and leaves it on a gap', async () => {
    const stub = env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('inbox-calendar'));
    await runInDurableObject(stub, async (_instance, state) => {
      const inbox = inboxStore(state.storage.sql);
      const tokens = new Map<string, string>();
      const book = { get: (a: string, c: string) => tokens.get(`${a}|${c}`) ?? null, set: (a: string, c: string, t: string) => { tokens.set(`${a}|${c}`, t); } };
      let answer: CalendarDelta = { state: 'rebased', sync_token: 's1' };
      const deps = { account: 'a@example.com', calendarId: 'primary', from: 0, google: { calendarDelta: async () => answer }, inbox, tokens: book };
      expect(await ingestCalendar(deps)).toEqual({ state: 'baseline' });
      answer = { state: 'delta', sync_token: 's2', events: [event('e1', '"1"'), event('e2', '"1"', 'cancelled')] };
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 2, duplicates: 0 });
      answer = { state: 'delta', sync_token: 's3', events: [event('e1', '"1"'), event('e1', '"2"')] };
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 1, duplicates: 1 });
      answer = { state: 'capped' };
      expect(await ingestCalendar(deps)).toEqual({ state: 'gap' });
      expect(tokens.get('a@example.com|primary')).toBe('s3');
      expect(inbox.listSince(0, 10).facts.map(f => f.body?.kind === 'calendar' ? `${f.body.event_id}:${f.body.change}` : null)).toEqual(['e1:updated', 'e2:cancelled', 'e1:updated']);
    });
  });
});

const at = (iso: string) => Date.parse(iso);
const version = (id: string, etag: string, start: string, end: string, extra: Partial<CalendarDeltaEvent> = {}) =>
  ({ id, etag, status: 'confirmed', title: `Event ${id}`, start, end, all_day: false, created: '2026-11-29T08:00:00Z', updated: '2026-11-29T08:00:00Z', ...extra }) as CalendarDeltaEvent;
const changes = (inbox: ReturnType<typeof inboxStore>) => inbox.listSince(0, 50).facts.flatMap(fact => fact.body?.kind === 'calendar'
  ? [{ id: fact.body.event_id, change: fact.body.change, starts: fact.body.starts_at, was: fact.body.previous_starts_at ?? null, block: fact.body.waldo_block ?? null }] : []);
const ingestWith = (name: string, run: (deps: Parameters<typeof ingestCalendar>[0] & { answer(next: CalendarDelta): void }, inbox: ReturnType<typeof inboxStore>) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_instance, state) => {
    const inbox = inboxStore(state.storage.sql);
    const tokens = new Map<string, string>(), reads = new Map<string, number>();
    let answer: CalendarDelta = { state: 'rebased', sync_token: 's0' };
    const book = { get: (a: string, c: string) => tokens.get(`${a}|${c}`) ?? null, set: (a: string, c: string, t: string) => { tokens.set(`${a}|${c}`, t); },
      readAt: (a: string, c: string) => reads.get(`${a}|${c}`) ?? null, markRead: (a: string, c: string, when: number) => { reads.set(`${a}|${c}`, when); } };
    const deps = { account: 'a@example.com', calendarId: 'primary', from: 0, now: at('2026-11-29T09:00:00Z'), google: { calendarDelta: async () => answer }, inbox, tokens: book,
      answer: (next: CalendarDelta) => { answer = next; } };
    await ingestCalendar(deps);
    await run(deps, inbox);
  });

describe('calendar change facts', () => {
  it('turns a push into one fact per changed event: created, moved with its old and new time, cancelled', async () => {
    await ingestWith('calendar-change-facts', async (deps, inbox) => {
      deps.answer({ state: 'delta', sync_token: 's1', events: [version('new', '"1"', '2026-11-30T10:00:00Z', '2026-11-30T11:00:00Z')] });
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 1, duplicates: 0 });
      deps.answer({ state: 'delta', sync_token: 's2', events: [
        version('new', '"2"', '2026-11-30T14:00:00Z', '2026-11-30T15:00:00Z', { updated: '2026-11-29T08:30:00Z' }),
        version('old', '"7"', '2026-12-01T09:00:00Z', '2026-12-01T09:30:00Z', { status: 'cancelled', created: '2026-10-01T08:00:00Z', updated: '2026-11-29T08:40:00Z' }),
      ] });
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 2, duplicates: 0 });
      // A cancelled event Waldo held a fact for carries the times it had, whatever the cancellation itself says.
      deps.answer({ state: 'delta', sync_token: 's3', events: [version('new', '"3"', '', '', { status: 'cancelled', updated: '2026-11-29T08:45:00Z' })] });
      await ingestCalendar(deps);
      expect(inbox.listSince(0, 50).facts.at(-1)!.body).toMatchObject({ change: 'cancelled', previous_starts_at: '2026-11-30T14:00:00Z', previous_ends_at: '2026-11-30T15:00:00Z' });
      expect(changes(inbox)).toEqual([
        { id: 'new', change: 'created', starts: '2026-11-30T10:00:00Z', was: null, block: null },
        { id: 'new', change: 'moved', starts: '2026-11-30T14:00:00Z', was: '2026-11-30T10:00:00Z', block: null },
        { id: 'old', change: 'cancelled', starts: '2026-12-01T09:00:00Z', was: null, block: null },
        { id: 'new', change: 'cancelled', starts: null, was: '2026-11-30T14:00:00Z', block: null },
      ]);
      const moved = inbox.listSince(0, 50).facts[1]!;
      expect(moved.body).toMatchObject({ calendar_id: 'primary', previous_ends_at: '2026-11-30T11:00:00Z', ends_at: '2026-11-30T15:00:00Z' });
    });
  });

  it('marks a Waldo block that was moved, and an edit that keeps the time is an update', async () => {
    await ingestWith('calendar-change-block', async (deps, inbox) => {
      deps.answer({ state: 'delta', sync_token: 's1', events: [version('blk', '"1"', '2026-11-30T09:00:00Z', '2026-11-30T11:00:00Z', { waldo_block: 'deep_work' })] });
      await ingestCalendar(deps);
      deps.answer({ state: 'delta', sync_token: 's2', events: [version('blk', '"2"', '2026-11-30T13:00:00Z', '2026-11-30T15:00:00Z', { waldo_block: 'deep_work', updated: '2026-11-29T08:50:00Z' })] });
      await ingestCalendar(deps);
      deps.answer({ state: 'delta', sync_token: 's3', events: [version('blk', '"3"', '2026-11-30T13:00:00Z', '2026-11-30T15:00:00Z', { waldo_block: 'deep_work', title: 'Renamed', updated: '2026-11-29T08:55:00Z' })] });
      await ingestCalendar(deps);
      expect(changes(inbox).map(({ change, block, was }) => ({ change, block, was }))).toEqual([
        { change: 'created', block: 'deep_work', was: null },
        { change: 'moved', block: 'deep_work', was: '2026-11-30T09:00:00Z' },
        { change: 'updated', block: 'deep_work', was: null },
      ]);
      expect(loopInboxPort(inbox).since(null, 10).facts[1]!.summary).toBe('Calendar moved (a deep work block Waldo placed): Event blk at 2026-11-30T13:00:00Z, was 2026-11-30T09:00:00Z');
    });
  });

  it('writes nothing new for a replayed push', async () => {
    await ingestWith('calendar-change-replay', async (deps, inbox) => {
      const push: CalendarDelta = { state: 'delta', sync_token: 's1', events: [version('e', '"1"', '2026-11-30T10:00:00Z', '2026-11-30T11:00:00Z'), version('f', '"4"', '2026-11-30T12:00:00Z', '2026-11-30T13:00:00Z', { status: 'cancelled' })] };
      deps.answer(push);
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 2, duplicates: 0 });
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 0, duplicates: 2 });
      expect(inbox.latest()).toBe(2);
    });
  });

  it('resyncs after an expired token (410) without duplicates: only what changed since the last read is written', async () => {
    await ingestWith('calendar-change-resync', async (deps, inbox) => {
      deps.answer({ state: 'delta', sync_token: 's1', events: [version('kept', '"1"', '2026-11-30T10:00:00Z', '2026-11-30T11:00:00Z'), version('shifted', '"1"', '2026-11-30T12:00:00Z', '2026-11-30T13:00:00Z')] });
      await ingestCalendar(deps);
      const before = inbox.latest();
      deps.answer({ state: 'rebased', sync_token: 's2', resync: [
        version('kept', '"1"', '2026-11-30T10:00:00Z', '2026-11-30T11:00:00Z'),
        version('shifted', '"2"', '2026-11-30T16:00:00Z', '2026-11-30T17:00:00Z', { updated: '2026-11-29T10:00:00Z' }),
        version('untouched', '"9"', '2026-12-02T10:00:00Z', '2026-12-02T11:00:00Z', { created: '2026-09-01T08:00:00Z', updated: '2026-09-01T08:00:00Z' }),
        version('gap', '"1"', '2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', { created: '2026-11-29T10:00:00Z', updated: '2026-11-29T10:00:00Z' }),
      ] });
      expect(await ingestCalendar({ ...deps, now: at('2026-11-29T11:00:00Z') })).toEqual({ state: 'read', inserted: 2, duplicates: 1 });
      expect(deps.tokens.get('a@example.com', 'primary')).toBe('s2');
      expect(changes(inbox).slice(before).map(({ id, change }) => `${id}:${change}`)).toEqual(['shifted:moved', 'gap:created']);
      deps.answer({ state: 'rebased', sync_token: 's3', resync: [version('kept', '"1"', '2026-11-30T10:00:00Z', '2026-11-30T11:00:00Z')] });
      expect(await ingestCalendar(deps)).toEqual({ state: 'read', inserted: 0, duplicates: 1 });
    });
  });
});
