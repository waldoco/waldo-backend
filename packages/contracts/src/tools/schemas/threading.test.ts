import { describe, expect, it } from 'vitest';
import {
  contextPinSpecSchema,
  deleteMessageArgsSchema,
  pinIncludePolicySchema,
  pinInheritanceSchema,
  pinSourceTypeSchema,
  restoreMessageArgsSchema,
  subthreadRefSchema,
  threadReplayRefSchema,
} from './threading';

// Owning ADRs: ADR-0039 (soft delete + recovery) and ADR-0077 (subthreads anchored to
// messages, context pins as references + policy, replay from the committed record).
// Invariants under test: the ttl↔expires_at coupling and half-anchored subthreads being
// unrepresentable. Failure modes caught: pin-vocabulary enum drift and a hard-delete
// slipping in as an extra arg.

describe('pin vocabulary (ADR-0077)', () => {
  it('source types are exactly the eight, in order', () => {
    expect(pinSourceTypeSchema.options).toEqual([
      'health_metric',
      'health_card',
      'gmail',
      'calendar',
      'document',
      'task',
      'waldo_card',
      'file',
    ]);
  });

  it('include policies are exactly the four, in order', () => {
    expect(pinIncludePolicySchema.options).toEqual([
      'next_turn',
      'until_unpinned',
      'ttl',
      'local_only',
    ]);
  });

  it('inheritance is exactly none | descendants', () => {
    expect(pinInheritanceSchema.options).toEqual(['none', 'descendants']);
  });
});

describe('contextPinSpec', () => {
  const base = {
    source_type: 'health_card',
    source_ref: 'card-1',
    include_policy: 'until_unpinned',
    inheritance: 'none',
    expires_at: null,
  } as const;

  it('accepts a reference-only pin', () => {
    expect(contextPinSpecSchema.safeParse(base).success).toBe(true);
  });

  it("accepts a 'ttl' pin that names its expiry", () => {
    expect(
      contextPinSpecSchema.safeParse({
        ...base,
        include_policy: 'ttl',
        expires_at: '2026-01-02T00:00:00Z',
      }).success,
    ).toBe(true);
  });

  it("rejects a 'ttl' pin without an expiry", () => {
    expect(contextPinSpecSchema.safeParse({ ...base, include_policy: 'ttl' }).success).toBe(false);
  });

  it("rejects an expiry on a non-'ttl' pin", () => {
    expect(
      contextPinSpecSchema.safeParse({ ...base, expires_at: '2026-01-02T00:00:00Z' }).success,
    ).toBe(false);
  });

  it('rejects an empty source_ref — a pin is a reference, never inline data', () => {
    expect(contextPinSpecSchema.safeParse({ ...base, source_ref: '' }).success).toBe(false);
  });
});

describe('subthreadRef', () => {
  it('accepts a parent anchored at a message', () => {
    expect(
      subthreadRefSchema.safeParse({ parent_thread_id: 'thr-1', anchor_message_id: 'msg-1' })
        .success,
    ).toBe(true);
  });

  it('rejects a half-anchored ref missing the anchor message', () => {
    expect(subthreadRefSchema.safeParse({ parent_thread_id: 'thr-1' }).success).toBe(false);
  });
});

describe('delete/restore message — the soft-delete + recovery pair (ADR-0039 rule 3)', () => {
  const ref = { message_id: 'msg-1', thread_id: 'thr-1' };

  it('accepts the same message ref on both tools', () => {
    expect(deleteMessageArgsSchema.safeParse(ref).success).toBe(true);
    expect(restoreMessageArgsSchema.safeParse(ref).success).toBe(true);
  });

  it('rejects a delete missing thread_id and a restore missing message_id', () => {
    expect(deleteMessageArgsSchema.safeParse({ message_id: 'msg-1' }).success).toBe(false);
    expect(restoreMessageArgsSchema.safeParse({ thread_id: 'thr-1' }).success).toBe(false);
  });

  it('rejects a hard-delete flag smuggled past the soft-delete contract', () => {
    expect(deleteMessageArgsSchema.safeParse({ ...ref, hard: true }).success).toBe(false);
  });
});

describe('threadReplayRef (ADR-0077)', () => {
  const base = { thread_id: 'thr-1', run_id: null, last_event_seq: 0 };

  it('accepts a reconnect with no run and a fresh sequence', () => {
    expect(threadReplayRefSchema.safeParse(base).success).toBe(true);
    expect(
      threadReplayRefSchema.safeParse({ ...base, run_id: 'run-1', last_event_seq: 12 }).success,
    ).toBe(true);
  });

  it('rejects a negative or fractional sequence', () => {
    expect(threadReplayRefSchema.safeParse({ ...base, last_event_seq: -1 }).success).toBe(false);
    expect(threadReplayRefSchema.safeParse({ ...base, last_event_seq: 1.5 }).success).toBe(false);
  });

  it('rejects a replay ref without its thread', () => {
    expect(threadReplayRefSchema.safeParse({ run_id: 'run-1', last_event_seq: 0 }).success).toBe(
      false,
    );
  });
});
