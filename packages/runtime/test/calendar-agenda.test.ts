import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { approvalDesk } from '../src/channels/approvals';
import { ownerEffectLedger } from '../src/channels/owner-effect-ledger';
import type { GoogleClient } from '../src/connectors/google';

// "Add the agenda to my 3 PM": the notes of a meeting already on the calendar are set by a move at its own times. The event has
// guests, so the owner approves it on a card that shows the notes and whether Google emails them; undo puts the old notes back.
const iso = (s: string) => s as never;
const slot = { start: '2026-11-02T15:00:00+05:30', end: '2026-11-02T16:00:00+05:30' };
const AGENDA = 'Agenda: launch numbers, then hiring.';

const agenda = async (name: string, notes?: string) => {
  const cards: string[] = [];
  const writes: { start: string; end: string; description?: string; sendUpdates?: string }[] = [];
  let event: Record<string, unknown> = { id: 'e1', title: 'Team sync', ...slot, all_day: false, attendees: 3, etag: 'v1', ...(notes ? { description: notes } : {}) };
  const out: { id?: string; done?: { toast: string; message: string }; undone?: { toast: string; message: string } } = {};
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), async (_instance, state) => {
    const client = {
      event: async () => event,
      moveEvent: async (_id: string, start: string, end: string, _etag: string, _marker: string, options?: { description?: string; sendUpdates?: string }) => {
        writes.push({ start, end, ...(options?.description !== undefined ? { description: options.description } : {}), ...(options?.sendUpdates ? { sendUpdates: options.sendUpdates } : {}) });
        const { description: _old, ...rest } = event;
        event = { ...rest, start, end, ...(options?.description ? { description: options.description } : options?.description === '' ? {} : _old === undefined ? {} : { description: _old }), etag: `v${writes.length + 1}` };
        return event;
      },
    } as unknown as GoogleClient;
    const desk = approvalDesk(state.storage.sql, {
      owner: 42, call: async (method, body) => { if (method === 'sendMessage') cards.push((body as { text: string }).text); return {}; },
      google: async () => client, newId: () => '1', now: () => Date.UTC(2026, 10, 2, 0, 0), timezone: 'Asia/Kolkata', log: () => undefined,
      effects: ownerEffectLedger(state.storage, () => Date.UTC(2026, 10, 2, 0, 0)),
    });
    out.id = await desk.propose({ action: 'move', event_id: 'e1', title: 'Team sync', start: iso(slot.start), end: iso(slot.end), description: AGENDA, send_updates: 'all', reason: 'agenda for the 3 PM' });
    out.done = await desk.decide(out.id, 'a', 'test');
    out.undone = await desk.decide(out.id, 'u', 'test');
  });
  return { cards, writes, out, event };
};

describe('an agenda for a meeting already on the calendar', () => {
  it('goes on a card with the notes and the guests emailed, is set at the same times on approval, and undo puts the old notes back', async () => {
    const { cards, writes, out, event } = await agenda('calendar-agenda', 'Old dial-in notes');
    expect(cards[0]).toBe(`Set the notes on "Team sync", Mon 2 Nov, 15:00–16:00. Google emails the 3 guests. agenda for the 3 PM\n\nNotes on the event, which every guest can read:\n${AGENDA}`);
    expect(out.done?.toast).toBe('Done');
    expect(writes).toEqual([{ ...slot, description: AGENDA, sendUpdates: 'all' }, { ...slot, description: 'Old dial-in notes', sendUpdates: 'all' }]);
    expect(out.undone?.toast).toBe('Undone');
    expect(event.description).toBe('Old dial-in notes');
  });

  it('clears the notes on undo when the meeting had none', async () => {
    const { writes, event } = await agenda('calendar-agenda-none');
    expect(writes.at(-1)).toEqual({ ...slot, description: '', sendUpdates: 'all' });
    expect(event.description).toBeUndefined();
  });
});
