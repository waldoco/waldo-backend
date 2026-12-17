import { describe, expect, it } from 'vitest';
import { END_RUN_MESSAGE_MAX_CHARS, END_RUN_REASON_MAX_CHARS, END_RUN_TIMERS_MAX, FACTS_SPACING_MAX_MINUTES, RHYTHM_MAX_MINUTES, RHYTHM_MIN_MINUTES, endRunArgsSchema, endRunResultSchema } from './end-run';

describe('end_run arguments', () => {
  it('takes each way a run can end, with its reason, and the words only where the owner hears them', () => {
    expect(endRunArgsSchema.safeParse({ outcome: 'send', reason: 'the meeting moved', message: 'Your 3pm moved to 4.' }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'ask_owner', reason: 'two slots fit', message: 'Gym at 6 or 7?' }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'already done' }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'follow_up', reason: 'reply not in yet; reminder set for 5pm' }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'send', reason: 'r'.repeat(END_RUN_REASON_MAX_CHARS), message: 'm'.repeat(END_RUN_MESSAGE_MAX_CHARS) }).success).toBe(true);
  });

  it('refuses a send or question without words, words on a silent end, a blank or long reason, and anything else', () => {
    expect(endRunArgsSchema.safeParse({ outcome: 'send', reason: 'x' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'ask_owner', reason: 'x', message: '  ' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'x', message: 'hi' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'follow_up', reason: 'x', message: 'hi' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: '   ' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r'.repeat(END_RUN_REASON_MAX_CHARS + 1) }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'add', at: '2026-12-01T17:00', note: 'n'.repeat(END_RUN_REASON_MAX_CHARS) }] }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'skip', id: 'baseline:close:2026-12-01', reason: 'n'.repeat(END_RUN_REASON_MAX_CHARS + 1) }] }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'skip', reason: 'x' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'x', at: '17:00' }).success).toBe(false);
  });

  it('takes a time to run again on a follow-up, timers on any end, and safety on words the owner gets', () => {
    expect(endRunArgsSchema.safeParse({ outcome: 'follow_up', reason: 'see if the deck went out', until: '2026-12-01T15:00' }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'add', at: '2026-12-01T12:00', note: 'check the deck' }, { op: 'move', id: 'baseline:brief:2026-12-02', at: '2026-12-02T08:00' }, { op: 'skip', id: 'baseline:check_in:2026-12-01', reason: 'away' }] }).success).toBe(true);
    expect(endRunArgsSchema.safeParse({ outcome: 'send', reason: 'r', message: 'I am here with you.', safety: 'self_harm' }).success).toBe(true);
  });

  it('takes the spacing of facts runs in whole minutes, 0 for the next fact, with its reason', () => {
    const spacing = (minutes: number, reason = 'steady mail') => endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'facts_spacing', minutes, ...(reason ? { reason } : {}) }] }).success;
    expect(spacing(15)).toBe(true);
    expect(spacing(0)).toBe(true);
    expect(spacing(7 * 24 * 60)).toBe(true);
    expect(spacing(FACTS_SPACING_MAX_MINUTES)).toBe(true);
    expect(spacing(-1)).toBe(false);
    expect(spacing(7.5)).toBe(false);
    expect(spacing(15, '')).toBe(false);
  });
  it('takes the mail that waits for the next run: labels, addresses or @domains, and the owner\'s own mail actions', () => {
    const wait = (timer: Record<string, unknown>) => endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'mail_wait', reason: 'offers the owner never opens', ...timer }] }).success;
    expect(wait({ labels: ['CATEGORY_PROMOTIONS'], senders: ['News@Shop.example', '@deals.example'] })).toBe(true);
    expect(wait({ labels: [], senders: [], owner_mail_actions: true })).toBe(true);
    expect(wait({ labels: ['CATEGORY_PROMOTIONS'], senders: ['not an address'] })).toBe(false);
    expect(wait({ labels: ['CATEGORY_PROMOTIONS'] })).toBe(false);
    expect(wait({ labels: [], senders: [], reason: '' })).toBe(false);
  });
  it('takes the effort for the runs Waldo starts, and an effort for the one run a timer starts', () => {
    const timers = (timer: Record<string, unknown>) => endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [timer] }).success;
    for (const level of ['low', 'medium', 'high']) expect(timers({ op: 'effort', level, reason: 'a quiet stretch' })).toBe(true);
    expect(timers({ op: 'add', at: '2030-03-03T09:00', note: 'board prep', effort: 'high' })).toBe(true);
    expect(timers({ op: 'effort', level: 'max', reason: 'r' })).toBe(false);
    expect(timers({ op: 'effort', level: 'low' })).toBe(false);
    expect(timers({ op: 'add', at: '2030-03-03T09:00', note: 'board prep', effort: 'extreme' })).toBe(false);
    expect(timers({ op: 'move', id: 'beat:1', at: '2030-03-03T09:00', effort: 'high' })).toBe(false);
  });
  it('takes a heartbeat rhythm in whole minutes from the shortest timer to a week, with its reason', () => {
    const rhythm = (day: number, night: number) => endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'rhythm', day_minutes: day, night_minutes: night, reason: 'a quiet week' }] }).success;
    expect(rhythm(240, 720)).toBe(true);
    expect(rhythm(RHYTHM_MIN_MINUTES, RHYTHM_MAX_MINUTES)).toBe(true);
    expect(rhythm(RHYTHM_MIN_MINUTES - 1, 360)).toBe(false);
    expect(rhythm(120, RHYTHM_MAX_MINUTES + 1)).toBe(false);
    expect(rhythm(90.5, 360)).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'rhythm', day_minutes: 120, night_minutes: 360 }] }).success).toBe(false);
  });
  it('refuses until off a follow-up, a bad time, an unknown timer, too many timers, and safety with no words', () => {
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', until: '2026-12-01T15:00' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'follow_up', reason: 'r', until: '15:00' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: [{ op: 'snooze', id: 'x' }] }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', timers: Array.from({ length: END_RUN_TIMERS_MAX + 1 }, () => ({ op: 'add', at: '2026-12-01T12:00', note: 'n' })) }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'nothing_to_send', reason: 'r', safety: 'self_harm' }).success).toBe(false);
    expect(endRunArgsSchema.safeParse({ outcome: 'send', reason: 'r', message: 'm', safety: 'suicide' }).success).toBe(false);
  });
});

describe('end_run replies', () => {
  it('takes up to three short answers to tap on a question, and nowhere else', () => {
    const end = (outcome: string, replies: unknown, message: string | undefined = 'How did the run go?') => endRunArgsSchema.safeParse({ outcome, reason: 'r', ...(message ? { message } : {}), replies }).success;
    expect(end('ask_owner', ['Done', 'Partly', 'Skipped'])).toBe(true);
    expect(end('send', ['Done'])).toBe(false);
    expect(end('nothing_to_send', ['Done'], undefined)).toBe(false);
    expect(end('ask_owner', [])).toBe(false);
    expect(end('ask_owner', ['A', 'B', 'C', 'D'])).toBe(false);
    expect(end('ask_owner', ['Done', 'done'])).toBe(false);
    expect(end('ask_owner', ['x'.repeat(21)])).toBe(false);
  });
});

describe('end_run result', () => {
  it('names the end the run took', () => {
    expect(endRunResultSchema.safeParse({ ended: true, outcome: 'follow_up' }).success).toBe(true);
    expect(endRunResultSchema.safeParse({ ended: false, outcome: 'follow_up' }).success).toBe(false);
  });
});
