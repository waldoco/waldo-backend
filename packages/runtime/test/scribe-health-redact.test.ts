import type { SanitiseDestination, SanitiseInput } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { sanitise } from '../src/scribe/sanitiser';

const CANARIES = ['1111111111111111', '2222222222222222', '3333333333333333'] as const;
const run = (payload: SanitiseInput['payload'], destination: SanitiseDestination, source_taint: 'external' | null) =>
  sanitise({ payload, destination, canary_tokens: [...CANARIES], source_taint });
// Owner ruling, 1 December 2026: outside content reaches the model with its readings as written. The outside-content health
// rules no longer touch what the model reads; every other destination keeps the denial.
const DENIED = { ok: false, check: 'health_value', reason: 'health_value_leak' } as const;

describe('A-7: health free text in external content reaches the model as written', () => {
  it('lets a mail about Form 16 reach the model untouched: a plain word and a number is not a health score on a read', () => {
    const mail = { subject: 'Form 16 for FY 2025-26', body: 'Hi Shivansh, your Form 16 is attached. Thanks, HR' };
    const result = run(mail, 'internal_context', 'external');
    expect(result).toMatchObject({ ok: true, payload: mail });
    if (result.ok) expect(result.redactions).not.toContainEqual(expect.objectContaining({ kind: 'health_value' }));
  });

  it('keeps a web page that mentions a reading whole for the model, finds the reading as a span, and denies it elsewhere', () => {
    const page = { page: 'Average HRV 52 ms in athletes. Read more below.' };
    expect(run(page, 'internal_context', 'external')).toEqual({ ok: true, source_taint: 'external', redactions: [], payload: page });
    for (const destination of ['memory_block', 'send_message'] as const) expect(run(page, destination, 'external')).toEqual(DENIED);
  });

  it('still denies the same payload at a third-party egress destination', () => {
    expect(run('HRV 52 ms', 'send_message', 'external')).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
    expect(run('HRV 52 ms', 'memory_block', 'external')).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
  });

  it('reads JSON-encoded structured health as structured, keeps it whole for the model and denies it elsewhere', () => {
    for (const payload of [[JSON.stringify({ hrv: 1, unit: 'ms' })], { output: JSON.stringify({ motion: 'walking' }) }]) {
      expect(run(payload, 'internal_context', 'external')).toMatchObject({ ok: true, payload });
      for (const destination of ['memory_block', 'send_message'] as const) expect(run(payload, destination, 'external')).toEqual(DENIED);
    }
  });

  it('keeps structured health correlation in external content whole at internal_context and finds it as structured', () => {
    const reading = { metric: 'hrv', measurement: 58, unit: 'ms' };
    expect(run(reading, 'internal_context', 'external')).toMatchObject({ ok: true, payload: reading });
    expect(run(reading, 'memory_block', 'external')).toEqual(DENIED);
  });
});

describe('a tool result the model reads as a JSON string', () => {
  const HOTEL = 'Deluxe Twin, sleeps 3. Free cancellation. Weight 23 kg per checked bag. Sleep 8 hours in blackout rooms. 120 steps to the beach. Rated 8.6 by 1,204 guests.';

  it('keeps an external page whole for the model, every reading-shaped span included', () => {
    const output = JSON.stringify({ ok: true, data: { url: 'https://www.agoda.com/hotel', text: HOTEL } });
    const turns = [{ call: { call_id: 'c1', name: 'browse_page', arguments: '{}' }, output }];
    const result = run(turns, 'internal_context', 'external');
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect((JSON.parse((result.payload as Array<{ output: string }>)[0]!.output) as { data: { text: string } }).data.text).toBe(HOTEL);
    expect(result.redactions).not.toContainEqual(expect.objectContaining({ kind: 'health_value' }));
  });

  it('keeps a wearable reading inside it whole for the model', () => {
    for (const data of [{ metric: 'hrv', value: 42, unit: 'ms' }, { hrv: 42, unit: 'ms' }]) {
      const turns = [{ call: { call_id: 'c1', name: 'browse_page', arguments: '{}' }, output: JSON.stringify({ ok: true, data }) }];
      expect(run(turns, 'internal_context', 'external')).toMatchObject({ ok: true, payload: turns });
      expect(run(turns, 'memory_block', 'external')).toEqual(DENIED);
    }
  });

  it('leaves the owner\'s own conversation about health as it is', () => {
    const text = 'I only slept 5 hours and my HRV was 42 ms this morning.';
    expect(run([{ role: 'user', content: text }], 'internal_context', null)).toMatchObject({ ok: true, payload: [{ role: 'user', content: text }] });
  });
});

describe('H-3: a read of the owner\'s own mail and calendar reaches the model whole', () => {
  const MAIL = [
    { from: 'hr@example.com', subject: 'Form 16 for FY 2025-26', snippet: 'Your Form 16 is attached.' },
    { from: 'dispatch@example.com', subject: 'Pickup', snippet: 'Please load 3 trucks by noon; recovery 2 days after the strike.' },
    { from: 'ops@example.com', subject: 'Recovery: 2 days', snippet: 'Load: 40 pallets. Form, 12 pages.' },
  ];
  const CALENDAR: SanitiseInput['payload'] = { events: [{ title: 'Load 3 trucks', type: 'load', attendees: 4 }, { name: 'Recovery', days: 2 }, { kind: 'form', pages: 16 }] };

  it('lets "Form 16", "load 3 trucks" and "recovery 2 days" survive a mail read word for word', () => {
    for (const payload of [{ messages: MAIL }, [{ call: { call_id: 'c1', name: 'search_communication', arguments: '{}' }, output: JSON.stringify({ ok: true, data: { messages: MAIL } }) }]]) {
      const result = run(payload, 'internal_context', 'external');
      expect(result).toMatchObject({ ok: true, payload });
      if (result.ok) expect(result.redactions).not.toContainEqual(expect.objectContaining({ kind: 'health_value' }));
    }
  });

  it('lets a calendar read with plain-word keys and labels through, ', () => {
    expect(run(CALENDAR, 'internal_context', 'external')).toMatchObject({ ok: true, payload: CALENDAR });
    expect(run({ load: 3, form: 16, recovery: 2 }, 'internal_context', 'external')).toMatchObject({ ok: true });
  });

  it('keeps a scored, unit-bearing or Waldo-named score and every sensor reading whole on a read', () => {
    for (const text of ['Recovery score 45 today', 'recovery 45% this morning', 'load score: 72', 'CRS 72', 'HRV 52 ms', 'slept 5 hours', 'form_score: 61']) {
      expect(run({ snippet: text }, 'internal_context', 'external')).toEqual({ ok: true, source_taint: 'external', redactions: [], payload: { snippet: text } });
      expect(run({ snippet: text }, 'memory_block', 'external')).toEqual(DENIED);
    }
    for (const payload of [{ recovery_score: 45 }, { metric: 'recovery score', value: 45 }, { form_score: 61, unit: 'pct' }, { hrv: 42, unit: 'ms' }] as SanitiseInput['payload'][]) {
      expect(run(payload, 'internal_context', 'external')).toMatchObject({ ok: true, payload });
      expect(run(payload, 'send_message', 'external')).toEqual(DENIED);
    }
  });

  it('keeps derived health scores out of memory and out of third-party sends, plain words included', () => {
    for (const destination of ['memory_block', 'send_message', 'draft_email', 'draft_document', 'outbox'] as const) {
      for (const taint of [null, 'external'] as const) {
        for (const text of ['Form 72 today', 'recovery 45', 'load: 80', 'CRS 72', 'recovery score 45']) {
          expect(run(text, destination, taint)).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
        }
      }
      expect(run({ recovery: 45, form: 61 }, destination, null)).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
    }
  });
});
