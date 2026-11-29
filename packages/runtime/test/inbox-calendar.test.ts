import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { CalendarDelta, CalendarDeltaEvent } from '../src/connectors/google';
import { ingestCalendar } from '../src/inbox/calendar';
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
