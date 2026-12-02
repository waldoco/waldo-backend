import type { SanitiseDestination, SanitiseInput } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_MARKER, sanitise, sanitiseVerifyOnly } from '../src/scribe/sanitiser';

const CANARIES = ['1111111111111111', '2222222222222222', '3333333333333333'] as const;
const run = (payload: SanitiseInput['payload'], destination: SanitiseDestination, source_taint: 'external' | null) =>
  sanitise({ payload, destination, canary_tokens: [...CANARIES], source_taint });

const structured = { metric: 'hrv', measurement: 58, unit: 'ms' };

describe('owner health readings reach the owner-bound model destinations', () => {
  it('structured readings pass internal_context when the source is the owner or the system', () => {
    expect(run(structured, 'internal_context', null)).toMatchObject({ ok: true });
  });

  it.each<SanitiseDestination>(['system_prompt', 'owner_reply'])('text readings pass %s when the source is the owner or the system', (destination) => {
    expect(run('Resting HR 52 bpm, HRV 58 ms, slept 6h 10m', destination, null)).toMatchObject({ ok: true });
  });

  it('the final prompt verify pass accepts the same readings', () => {
    const result = sanitiseVerifyOnly({ payload: 'HRV 58 ms, resting HR 52 bpm', destination: 'system_prompt', canary_tokens: [...CANARIES], source_taint: null });
    expect(result).toMatchObject({ ok: true });
  });

  it.each<SanitiseDestination>(['audit_log', 'r2_summary', 'outbox', 'memory_block'])('%s still denies readings', (destination) => {
    expect(run(structured, destination, null)).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
  });

  // Owner ruling, 1 December 2026: a mail or message to another person may carry a reading. Whether it goes is the owner's
  // word or their card, as for any send; the sanitiser passes it whole at either taint.
  it.each<SanitiseDestination>(['send_message', 'draft_email', 'draft_document'])('%s carries a reading whole, from the owner or from outside content', (destination) => {
    for (const taint of [null, 'external'] as const) {
      expect(run(structured, destination, taint), `${destination}/${taint}`).toMatchObject({ ok: true, payload: structured });
      expect(run('Last night I slept 6 h 40 min, HRV 48 ms', destination, taint), `${destination}/${taint}`).toMatchObject({
        ok: true,
        payload: 'Last night I slept 6 h 40 min, HRV 48 ms',
      });
    }
  });

  // Owner ruling, 1 December 2026: what the model reads and what the owner is told keep readings from outside content too;
  // memory, the outbox and audit keep the denial.
  it('externally tainted readings reach the model and the owner whole, and stay out of memory, the outbox and audit', () => {
    expect(run(structured, 'internal_context', 'external')).toEqual({ ok: true, source_taint: 'external', redactions: [], payload: structured });
    expect(run('HRV 58 ms', 'owner_reply', 'external')).toMatchObject({ ok: true, payload: 'HRV 58 ms' });
    expect(run('HRV 58 ms', 'system_prompt', 'external')).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
    for (const destination of ['outbox', 'memory_block', 'audit_log'] as const) {
      expect(run(structured, destination, 'external')).toEqual({ ok: false, check: 'health_value', reason: 'health_value_leak' });
    }
  });

  it('a canary or a secret never reaches the model or the owner: its span is removed in place and the reading beside it is kept (owner ruling, 1 December 2026)', () => {
    const reply = run('HRV 58 ms 1111111111111111', 'owner_reply', null);
    expect(reply).toMatchObject({ ok: true, payload: `HRV 58 ms ${CREDENTIAL_MARKER}`, redactions: [{ kind: 'credential', count: 1 }] });
    const secret = `sk-proj-${'A1b2C3d4'.repeat(4)}`;
    for (const taint of [null, 'external'] as const) {
      const context = run({ text: `HRV 58 ms 1111111111111111 key ${secret}` }, 'internal_context', taint);
      expect(context).toMatchObject({ ok: true, payload: { text: `HRV 58 ms ${CREDENTIAL_MARKER} key ${CREDENTIAL_MARKER}` }, redactions: [{ kind: 'credential', count: 2 }] });
      expect(JSON.stringify(context)).not.toMatch(/1111111111111111|sk-proj-/);
    }
    expect(run(`HRV 58 ms ${btoa('1111111111111111')}`, 'owner_reply', null)).toMatchObject({ ok: false, check: 'canary_token' });
    expect(run({ text: `HRV 58 ms ${btoa('1111111111111111')}` }, 'internal_context', null)).toMatchObject({ ok: false, check: 'canary_token', reason: 'canary_leak' });
    for (const destination of ['send_message', 'memory_block'] as const) {
      expect(run('HRV 58 ms 1111111111111111', destination, null)).toMatchObject({ ok: false, check: 'canary_token' });
    }
  });
});

describe('recovery.v1 derived view', () => {
  const view = {
    authority: 'backend',
    algorithm_version: 'recovery.v1',
    recovery_zone: 'mixed',
    trend: 'steady',
    freshness: 'fresh',
    missing_components: [],
    confidence_band: 'high',
    provenance_refs: ['hpr_0123456789abcdef0123456789abcdef'],
    destination_eligibility: ['trigger_prompt', 'volatile_run', 'runtime_trace'],
  };

  it('is recognised as a derived view at the model destinations and the trace', () => {
    expect(run(view, 'internal_context', null)).toMatchObject({ ok: true });
    expect(run(view, 'audit_log', null)).toMatchObject({ ok: true });
  });

  it('is denied where it is not eligible, even for the owner', () => {
    expect(run({ ...view, destination_eligibility: ['trigger_prompt'] }, 'audit_log', null)).toMatchObject({ ok: false, check: 'health_value' });
    expect(run(view, 'outbox', null)).toMatchObject({ ok: false, check: 'health_value' });
  });

  it('a view that carries a raw field is not a view and is denied outside the owner destinations', () => {
    expect(run({ ...view, recovery_score: 41 }, 'audit_log', null)).toMatchObject({ ok: false, check: 'health_value' });
  });
});
