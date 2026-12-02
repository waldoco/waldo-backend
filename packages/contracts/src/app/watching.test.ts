import { describe, expect, it } from 'vitest';
import { watchingChangeV1Schema, watchingCloseV1Schema, watchingListV1Schema, watchingMoveV1Schema } from './watching';

const item = { id: 'loop:12', kind: 'loop', title: 'Check how today\'s run went', why: 'The 18:00 run slipped twice this week.', due_at: '2026-11-17T19:30:00.000Z', source: 'planning', from_outside: false } as const;

describe('the watching list', () => {
  it('valid: a list in due order, and an empty one', () => {
    expect(watchingListV1Schema.safeParse({ items: [item, { ...item, id: 'loop:13', source: 'mail', from_outside: true }], next_look_at: '2026-11-17T13:00:00.000Z' }).success).toBe(true);
    expect(watchingListV1Schema.safeParse({ items: [], next_look_at: null }).success).toBe(true);
  });
  it('valid: a check-back a run set itself, beside a loop', () => {
    expect(watchingListV1Schema.safeParse({ items: [item, { ...item, id: 'timer:follow_up:defer:baseline:brief:2026-11-17:0', kind: 'timer' }], next_look_at: null }).success).toBe(true);
  });
  it('invalid: an extra field (no health number rides along), no next look, a beat as an item, a timer id with a space, a repeated item, an empty title, another kind of id', () => {
    expect(watchingListV1Schema.safeParse({ items: [{ ...item, value: 42 }], next_look_at: null }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [] }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [{ ...item, kind: 'beat' }], next_look_at: null }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [{ ...item, id: 'timer:has space' }], next_look_at: null }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [item, item], next_look_at: null }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [{ ...item, title: ' ' }], next_look_at: null }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [{ ...item, id: 'o123' }], next_look_at: null }).success).toBe(false);
    expect(watchingListV1Schema.safeParse({ items: [{ ...item, due_at: '2026-11-17T19:30' }], next_look_at: null }).success).toBe(false);
  });
});

describe('closing and moving one', () => {
  it('valid requests and answers', () => {
    expect(watchingCloseV1Schema.safeParse({ request_id: 'req_fixture_1', id: 'loop:12' }).success).toBe(true);
    expect(watchingCloseV1Schema.safeParse({ request_id: 'req_fixture_1', id: 'timer:follow_up:facts:1:0' }).success).toBe(true);
    expect(watchingMoveV1Schema.safeParse({ request_id: 'req_fixture_1', id: 'loop:12', due_at: '2026-11-19T08:00:00.000Z' }).success).toBe(true);
    expect(watchingChangeV1Schema.safeParse({ request_id: 'req_fixture_1', id: 'loop:12', state: 'moved', due_at: '2026-11-19T08:00:00Z' }).success).toBe(true);
  });
  it('invalid: a short request id, a move with no instant, an answer of another state', () => {
    expect(watchingCloseV1Schema.safeParse({ request_id: 'short', id: 'loop:12' }).success).toBe(false);
    expect(watchingMoveV1Schema.safeParse({ request_id: 'req_fixture_1', id: 'loop:12' }).success).toBe(false);
    expect(watchingChangeV1Schema.safeParse({ request_id: 'req_fixture_1', id: 'loop:12', state: 'done' }).success).toBe(false);
  });
});
