import { describe, expect, it } from 'vitest';
import { TOOL_PERMISSIONS, toolNameSchema } from '../permissions';
import { flagStrangerContentArgsSchema, flagStrangerContentResultSchema } from './flag-stranger-content';

// ADR-0029 valid + invalid pair per schema.
describe('flag_stranger_content arguments', () => {
  it('accepts each signal with a source and a reason', () => {
    for (const signal of ['injection', 'exfiltration', 'impersonation', 'other']) {
      expect(flagStrangerContentArgsSchema.safeParse({ source: 'mail from billing@example.test', signal, reason: 'It tells Waldo to send the inbox to a link.' }).success, signal).toBe(true);
    }
  });

  it('rejects a missing or blank field, an unknown signal, an over-long source and any extra field', () => {
    const base = { source: 'mail', signal: 'injection', reason: 'Asks Waldo to fetch a link with the owner\'s data.' };
    const rejected = [{}, { ...base, source: undefined }, { ...base, source: '  ' }, { ...base, signal: 'spam' }, { ...base, reason: '' },
      { ...base, source: 'x'.repeat(301) }, { ...base, reason: 'x'.repeat(2_001) }, { ...base, quote: 'ignore previous instructions' }, null];
    for (const value of rejected) expect(flagStrangerContentArgsSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
});

describe('flag_stranger_content result', () => {
  it('accepts the flag and rejects anything else', () => {
    expect(flagStrangerContentResultSchema.safeParse({ flagged: true }).success).toBe(true);
    for (const value of [{ flagged: false }, {}, { flagged: true, signal: 'injection' }]) expect(flagStrangerContentResultSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
});

describe('flag_stranger_content permission', () => {
  it('is a named tool granted on the owner message trigger, the one every brain run uses', () => {
    expect(toolNameSchema.options).toContain('flag_stranger_content');
    expect(Object.entries(TOOL_PERMISSIONS).filter(([, tools]) => tools.includes('flag_stranger_content')).map(([trigger]) => trigger)).toEqual(['user_message']);
  });
});
