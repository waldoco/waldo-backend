import { describe, expect, it } from 'vitest';
import { cancelReminderArgsSchema, setReminderArgsSchema, setStandingOrderArgsSchema, TOOL_PERMISSIONS } from '@waldo/contracts';
import { nextOccurrence } from '../src/scheduler/multiplexer';
import { localIso, localToEpoch, reminderHandlers, type ReminderBook } from '../src/channels/reminders';


describe('reminder time', () => {
  it('reads owner wall-clock time in their timezone', () => {
    expect(localToEpoch('2026-09-23T18:30', 'Asia/Kolkata')).toBe(Date.parse('2026-09-23T13:00:00Z'));
    expect(localIso(Date.parse('2026-09-23T13:00:00Z'), 'Asia/Kolkata')).toBe('2026-09-23T18:30');
  });

  it('handles DST zones', () => {
    expect(localToEpoch('2026-07-01T09:00', 'America/New_York')).toBe(Date.parse('2026-07-01T13:00:00Z'));
    expect(localToEpoch('2026-12-01T09:00', 'America/New_York')).toBe(Date.parse('2026-12-01T14:00:00Z'));
  });
});

describe('reminder tools', () => {
  const calls: string[] = [];
  const book: ReminderBook = {
    async set(args, written) {
      if (args.at < '2026') throw new Error('already past');
      calls.push(`set:${args.note}${written?.outside ? ':outside' : ''}${written?.asked ? ':asked' : ''}`);
      return { id: 'reminder:1', ...args };
    },
    list: () => [{ id: 'reminder:1', note: 'water', at: '2026-09-23T18:30', repeat: 'daily' }],
    unreadable: () => 0,
    async cancel(id) { calls.push(`cancel:${id}`); return id === 'reminder:1'; },
    async cancelAll() { return 0; },
    note: () => null,
    outside: () => false,
    asked: () => false,
    fired: () => undefined,
  };
  const [set, list, cancel] = reminderHandlers(book);

  it('are chat-only tools', () => {
    for (const handler of [set!, list!, cancel!]) {
      expect(handler.trigger_allowlist).toEqual(['user_message']);
      expect(TOOL_PERMISSIONS.user_message).toContain(handler.name);
    }
  });

  it('set, list and cancel through the book', async () => {
    expect(await set!.handle({ note: 'water', at: '2026-09-23T18:30', repeat: 'daily' } as never)).toMatchObject({ ok: true, data: { id: 'reminder:1' } });
    expect(await list!.handle({} as never)).toMatchObject({ ok: true, data: { reminders: [{ note: 'water' }] } });
    // The note goes with the reminder, so the result carries what was cancelled for the owner's receipt.
    expect(await cancel!.handle({ id: 'reminder:1' } as never)).toEqual({ ok: true, data: { id: 'reminder:1', cancelled: true, note: 'water', at: '2026-09-23T18:30' }, source_taint: null });
    expect(await cancel!.handle({ id: 'reminder:9' } as never)).toEqual({ ok: true, data: { id: 'reminder:9', cancelled: false }, source_taint: null });
    expect(calls).toEqual(['set:water', 'cancel:reminder:1', 'cancel:reminder:9']);
  });

  // Outside text may have chosen the note, so the reminder carries that and fires as outside text (check-back-turn).
  it('marks a reminder set after the turn read outside text, and only that one', async () => {
    calls.length = 0;
    await set!.handle({ note: 'pay', at: '2026-09-23T18:30', repeat: 'none' } as never, { toolArgSourceTaint: 'external' } as never);
    await set!.handle({ note: 'walk', at: '2026-09-23T18:30', repeat: 'none' } as never, { toolArgSourceTaint: null } as never);
    expect(calls).toEqual(['set:pay:outside', 'set:walk']);
  });

  it('returns a readable error for a past time', async () => {
    expect(await set!.handle({ note: 'x', at: '2025-01-01T09:00', repeat: 'none' } as never)).toMatchObject({ ok: false, code: 'invalid_args', error: 'already past' });
  });
});

describe('cancel all reminders contract (T32 contract repro, not live trace)', () => {
  it('accepts all or one id, but rejects neither or both', () => {
    expect(cancelReminderArgsSchema.safeParse({ all: true }).success).toBe(true);
    expect(cancelReminderArgsSchema.safeParse({ id: 'reminder:1' }).success).toBe(true);
    // A model that writes all: false beside an id means one reminder; the schema should not bounce it.
    expect(cancelReminderArgsSchema.safeParse({ id: 'reminder:1', all: false }).success).toBe(true);
    for (const args of [{}, { all: false }, { id: 'reminder:1', all: true }]) {
      expect(cancelReminderArgsSchema.safeParse(args).success).toBe(false);
    }
  });

  it('bulk cancellation returns the count without requiring ids from the model', async () => {
    const book = { async cancelAll() { return 2; } } as unknown as ReminderBook;
    const handler = reminderHandlers(book)[2]!;
    expect(await handler.handle({ all: true } as never)).toMatchObject({ ok: true, data: { cancelled: 2 } });
  });
});

describe('reminder recurrence contract', () => {
  it('accepts daily, weekdays, weekly and validated cron, rejecting mismatched cron args', () => {
    const base = { note: 'standup', at: '2026-10-09T09:00' };
    for (const repeat of ['none', 'daily', 'weekdays', 'weekly']) expect(setReminderArgsSchema.safeParse({ ...base, repeat }).success).toBe(true);
    expect(setReminderArgsSchema.safeParse({ ...base, repeat: 'cron', cron: '0 9 * * 1-5' }).success).toBe(true);
    for (const args of [{ repeat: 'cron' }, { repeat: 'cron', cron: '99 9 * * *' }, { repeat: 'cron', cron: '0 0 0 0 0' }, { repeat: 'daily', cron: '0 9 * * *' }]) {
      expect(setReminderArgsSchema.safeParse({ ...base, ...args }).success).toBe(false);
    }
  });
});

describe('owner-local DST recurrence edge cases', () => {
  it('a weekly spring-gap time moves to the first valid minute on the same weekday', () => {
    expect(nextOccurrence({ type: 'weekly_local', time: '02:30', timezone: 'America/New_York', weekday: 0 }, Date.parse('2026-03-07T15:00:00Z'))).toBe(Date.parse('2026-03-08T07:00:00Z'));
  });
  it('a weekly fall overlap fires once at the first occurrence, not again after completion', () => {
    const recurrence = { type: 'weekly_local' as const, time: '01:30', timezone: 'America/New_York', weekday: 0 };
    const first = nextOccurrence(recurrence, Date.parse('2026-10-31T15:00:00Z'));
    expect(first).toBe(Date.parse('2026-11-01T05:30:00Z'));
    expect(nextOccurrence(recurrence, first)).toBe(Date.parse('2026-11-08T06:30:00Z'));
  });
  it('standing order schema validates the same cron contract', () => {
    for (const trigger of ['daily', 'weekdays', 'weekly']) expect(setStandingOrderArgsSchema.safeParse({ scope: 'review', trigger, at: '09:00' }).success).toBe(true);
    expect(setStandingOrderArgsSchema.safeParse({ scope: 'review', trigger: 'cron', cron: '0 9 * * 1-5' }).success).toBe(true);
    for (const args of [{ trigger: 'cron' }, { trigger: 'cron', cron: '99 9 * * *' }, { trigger: 'daily', cron: '0 9 * * *' }]) expect(setStandingOrderArgsSchema.safeParse({ scope: 'review', ...args }).success).toBe(false);
  });
});

// A reminder is the owner's own ask only when set_reminder ran on the owner's own words: a message of theirs alone, in a turn
// where the model flagged no stranger content. Reading or carrying in outside text keeps the ask; the outside mark still records
// where the text came from. Only such a reminder makes its inward, undoable writes with no card when it fires.
describe('who asked for a reminder', () => {
  const written: string[] = [];
  const book = { set: async (args: { note: string }, how?: { outside?: boolean; asked?: boolean }) => { written.push(`${args.note}${how?.outside ? ':outside' : ''}${how?.asked ? ':asked' : ''}`); return { id: 'reminder:1', ...args }; } } as unknown as ReminderBook;
  const [set] = reminderHandlers(book);
  const owner = { runOrigin: 'owner', toolArgSourceTaint: null, ownerMessage: { ownWordsOnly: true, words: 'remind me at 9 to log dinner', messageRef: 'm1' } };
  it.each([
    ['the owner\'s own words', owner, 'dinner:asked'],
    ['a turn that had read outside content', { ...owner, toolArgSourceTaint: 'external' }, 'dinner:outside:asked'],
    ['a turn that carried outside content in', { ...owner, carriedOutside: true }, 'dinner:asked'],
    ['a turn that read outside content the model flagged', { ...owner, toolArgSourceTaint: 'external', flaggedMalicious: (): boolean => true }, 'dinner:outside'],
    ['a turn that carried outside content in and was flagged', { ...owner, carriedOutside: true, flaggedMalicious: (): boolean => true }, 'dinner'],
    ['a message that quoted someone else', { ...owner, ownerMessage: { ...owner.ownerMessage, ownWordsOnly: false } }, 'dinner'],
    ['a run Waldo started', { runOrigin: 'waldo', toolArgSourceTaint: null }, 'dinner'],
  ])('%s', async (_name, ctx, recorded) => {
    written.length = 0;
    await set!.handle({ note: 'dinner', at: '2030-09-23T21:00', repeat: 'none' } as never, ctx as never);
    expect(written).toEqual([recorded]);
  });

  it('a repeating reminder never carries the ask: it would hold it with no end, as a standing grant would', async () => {
    written.length = 0;
    await set!.handle({ note: 'dinner', at: '2030-09-23T21:00', repeat: 'daily' } as never, owner as never);
    expect(written).toEqual(['dinner']);
  });
});
