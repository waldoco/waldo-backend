import { describe, expect, it } from 'vitest';
import { joinLifeModelArgsSchema, rememberArgsSchema, forgetMemoryArgsSchema } from './memory';
import { ALWAYS_ON_TOOLS, TOOL_PERMISSIONS } from '../permissions';
import { EXTERNAL_ORIGIN_TOOLS, PRIVILEGED_ACTION_TOOLS } from '../handler';
describe('owner memory tool contracts', () => {
  it('accepts short evidence and rejects invalid or authority-bearing memory args', () => {
    expect(rememberArgsSchema.safeParse({ kind: 'preference', text: 'Tea', evidence_quote: 'चाय' }).success).toBe(true);
    for (const args of [{ kind: 'permission', text: 'x', evidence_quote: 'x' }, { kind: 'fact', text: 'x', evidence_quote: '' }, { kind: 'fact', text: 'x', evidence_quote: 'x', replaces_id: 0 }, { kind: 'fact', text: 'x', evidence_quote: 'x', origin: 'owner' }]) expect(rememberArgsSchema.safeParse(args).success).toBe(false);
  });
  it('takes a claim id as shown in memory lines (c12), as a bare number, or as that number written as text, and nothing else', () => {
    expect(rememberArgsSchema.parse({ kind: 'fact', text: 'x', evidence_quote: 'x', replaces_id: 'c12' }).replaces_id).toBe(12);
    expect(rememberArgsSchema.parse({ kind: 'fact', text: 'x', evidence_quote: 'x', replaces_id: '47' }).replaces_id).toBe(47);
    expect(rememberArgsSchema.parse({ kind: 'fact', text: 'x', evidence_quote: 'x', replaces_id: 12 }).replaces_id).toBe(12);
    expect(forgetMemoryArgsSchema.parse({ claim_ids: ['c3', 4], scope_note: 'n' }).claim_ids).toEqual([3, 4]);
    for (const id of ['c0', 'c', '0', '012', 'C12', 'c1.5', 'c-1', 'c12 ', 'x12', `c${'9'.repeat(20)}`]) {
      expect(rememberArgsSchema.safeParse({ kind: 'fact', text: 'x', evidence_quote: 'x', replaces_id: id }).success, id).toBe(false);
    }
  });
  it('names a replaced claim by its text as a non-empty string of bounded length', () => {
    expect(rememberArgsSchema.parse({ kind: 'event', text: 'x', evidence_quote: 'x', replaces_text: '  Interview on Friday ' }).replaces_text).toBe('Interview on Friday');
    for (const replaces_text of ['', '   ', 'x'.repeat(501), 12, null]) {
      expect(rememberArgsSchema.safeParse({ kind: 'event', text: 'x', evidence_quote: 'x', replaces_text }).success, String(replaces_text)).toBe(false);
    }
  });
  it('requires a real forget selector and UTF-16 integer span', () => {
    expect(forgetMemoryArgsSchema.safeParse({ source: { message_ref: 'tg-1', start: 2, end: 5 }, scope_note: 'this span' }).success).toBe(true);
    for (const args of [{ scope_note: 'none' }, { claim_ids: [], scope_note: 'none' }, { source: { message_ref: 'tg-1', start: 5, end: 2 }, scope_note: 'bad' }, { source: { message_ref: 'tg-1', start: 0.5, end: 2 }, scope_note: 'bad' }]) expect(forgetMemoryArgsSchema.safeParse(args).success).toBe(false);
  });
  it('keeps owner memory tools always on and out of outbound/external classes', () => {
    for (const tool of ['remember', 'read_memory', 'forget_memory'] as const) {
      expect(ALWAYS_ON_TOOLS).toContain(tool);
      expect(TOOL_PERMISSIONS.user_message).toContain(tool);
      expect(EXTERNAL_ORIGIN_TOOLS).not.toContain(tool);
      expect(PRIVILEGED_ACTION_TOOLS).not.toContain(tool);
    }
  });
  it('join_life_model takes a short reason and nothing else', () => {
    expect(joinLifeModelArgsSchema.safeParse({ reason: 'a week of low HRV after late calls' }).success).toBe(true);
    for (const args of [{}, { reason: '' }, { reason: 'x'.repeat(201) }, { reason: 'ok', now: true }]) expect(joinLifeModelArgsSchema.safeParse(args).success, JSON.stringify(args)).toBe(false);
  });
});
