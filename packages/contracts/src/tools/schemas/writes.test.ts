// Mutating tool arg schemas (ADR-0021; execute_code ADR-0023; drafts ADR-0027). Invariants
// under test: strictObject arg boundaries, single-owner vocabulary reuse (channel —
// identity-asserted, not re-declared), and the ADR-0023 sandbox caps. Failure mode caught: a
// mutating tool's arg surface silently widening — extra keys, minted vocabulary, loosened caps
// — past the autonomy gate.
import { describe, expect, it } from 'vitest';
import { channelNameSchema } from '../../adapters/channel';
import {
  sendAgentMailArgsSchema,
  draftEmailArgsSchema,
  executeCodeArgsSchema,
  proposeActionArgsSchema,
  sendMessageArgsSchema,
} from './writes';

const key = 'a'.repeat(64);

describe('proposeActionArgs', () => {
  const base = { tool: 'set_reminder', args: { note: 'Pay invoice 44' }, reasoning: 'the vendor email asks for it' } as const;

  it('freezes a tool name, its arguments and the reasoning', () => {
    expect(proposeActionArgsSchema.parse(base)).toEqual(base);
  });

  it('rejects a missing tool, non-object args or an unknown extra key (strictObject)', () => {
    expect(proposeActionArgsSchema.safeParse({ ...base, tool: '' }).success).toBe(false);
    expect(proposeActionArgsSchema.safeParse({ ...base, args: 'title=x' }).success).toBe(false);
    expect(proposeActionArgsSchema.safeParse({ ...base, urgency: 'high' }).success).toBe(false);
  });
});

describe('sendMessageArgs', () => {
  const base = {
    channel: 'telegram',
    content: 'nudge: recovery window starts in 20 min',
    idempotency_key: key,
  } as const;

  it('reuses the channel single owner — imported, never re-declared', () => {
    expect(sendMessageArgsSchema.shape.channel).toBe(channelNameSchema);
  });

  it('accepts every canonical channel, including discord', () => {
    expect(sendMessageArgsSchema.safeParse(base).success).toBe(true);
    expect(sendMessageArgsSchema.safeParse({ ...base, channel: 'discord' }).success).toBe(true);
  });

  it('rejects a non-canonical channel', () => {
    expect(sendMessageArgsSchema.safeParse({ ...base, channel: 'sms' }).success).toBe(false);
  });

  it('rejects a missing idempotency_key — delivery is exactly-once', () => {
    const { idempotency_key: _ik, ...rest } = base;
    expect(sendMessageArgsSchema.safeParse(rest).success).toBe(false);
  });

  it('rejects a non-64-hex idempotency_key', () => {
    expect(sendMessageArgsSchema.safeParse({ ...base, idempotency_key: 'retry-1' }).success).toBe(
      false,
    );
  });

  it('accepts content at 4096 chars and rejects 4097', () => {
    expect(sendMessageArgsSchema.safeParse({ ...base, content: 'x'.repeat(4_096) }).success).toBe(
      true,
    );
    expect(sendMessageArgsSchema.safeParse({ ...base, content: 'x'.repeat(4_097) }).success).toBe(
      false,
    );
  });

  it('rejects a model-supplied user_id (identity comes from trusted context)', () => {
    expect(sendMessageArgsSchema.safeParse({ ...base, user_id: 'user-1' }).success).toBe(false);
  });
});

describe('draftEmailArgs', () => {
  const base = {
    to: ['sam@example.com'],
    subject: 'boundary for Thursday',
    body_markdown: 'Hi Sam,',
  } as const;

  it('accepts a minimal draft and one with cc and thread continuation', () => {
    expect(draftEmailArgsSchema.safeParse(base).success).toBe(true);
    expect(
      draftEmailArgsSchema.safeParse({
        ...base,
        cc: ['ops@example.com'],
        reply_to_thread_id: 'thread-1',
        in_reply_to_msg_id: 'msg-1',
      }).success,
    ).toBe(true);
  });

  it('rejects an empty recipient list', () => {
    expect(draftEmailArgsSchema.safeParse({ ...base, to: [] }).success).toBe(false);
  });

  it('rejects 51 recipients', () => {
    const to = Array.from({ length: 51 }, (_, i) => `u${i}@example.com`);
    expect(draftEmailArgsSchema.safeParse({ ...base, to }).success).toBe(false);
  });

  it('rejects a malformed address — bare emails only at the tool seam', () => {
    expect(
      draftEmailArgsSchema.safeParse({ ...base, to: ['Sam <sam@example.com>'] }).success,
    ).toBe(false);
  });

  it('accepts a body at 10_000 chars and rejects 10_001 (sanitiser size cap)', () => {
    expect(
      draftEmailArgsSchema.safeParse({ ...base, body_markdown: 'x'.repeat(10_000) }).success,
    ).toBe(true);
    expect(
      draftEmailArgsSchema.safeParse({ ...base, body_markdown: 'x'.repeat(10_001) }).success,
    ).toBe(false);
  });

  it('rejects a send-shaped extra key — drafts only, never sends', () => {
    expect(draftEmailArgsSchema.safeParse({ ...base, send: true }).success).toBe(false);
  });
});

describe('executeCodeArgs', () => {
  const base = { language: 'python', code: 'print(1)' } as const;

  it('language is exactly python/js, in order', () => {
    expect(executeCodeArgsSchema.shape.language.options).toEqual(['python', 'js']);
  });

  it('defaults to a closed sandbox: empty egress, 30_000 ms, 256 MB', () => {
    const parsed = executeCodeArgsSchema.parse(base);
    expect(parsed.allow_hosts).toEqual([]);
    expect(parsed.timeout_ms).toBe(30_000);
    expect(parsed.memory_mb).toBe(256);
  });

  it('rejects a timeout over the 30_000 ms hard cap', () => {
    expect(executeCodeArgsSchema.safeParse({ ...base, timeout_ms: 30_001 }).success).toBe(false);
  });

  it('rejects memory below the 64 MB floor', () => {
    expect(executeCodeArgsSchema.safeParse({ ...base, memory_mb: 32 }).success).toBe(false);
  });

  it('rejects an out-of-domain language', () => {
    expect(executeCodeArgsSchema.safeParse({ ...base, language: 'ruby' }).success).toBe(false);
  });

  it('rejects more than 20 allow_hosts', () => {
    const allow_hosts = Array.from({ length: 21 }, (_, i) => `h${i}.example.com`);
    expect(executeCodeArgsSchema.safeParse({ ...base, allow_hosts }).success).toBe(false);
  });

  it('rejects empty code', () => {
    expect(executeCodeArgsSchema.safeParse({ ...base, code: '' }).success).toBe(false);
  });
});

describe('sendAgentMailArgs', () => {
  const base = { to: ['lee@example.com'], subject: 'Friday', body_markdown: 'See you at **4**.' };

  it('accepts a new mail and a reply in a thread, with copies', () => {
    expect(sendAgentMailArgsSchema.safeParse(base).success).toBe(true);
    expect(sendAgentMailArgsSchema.safeParse({ ...base, cc: ['sam@example.com'], in_reply_to: '<abc.123@mail.example.com>' }).success).toBe(true);
    const fifty = Array.from({ length: 50 }, (_, i) => `p${i}@example.com`);
    expect(sendAgentMailArgsSchema.safeParse({ ...base, to: fifty.slice(0, 25), cc: fifty.slice(25) }).success).toBe(true);
  });

  it.each([
    ['no recipients', { ...base, to: [] }],
    ['a recipient that is not an address', { ...base, to: ['Lee'] }],
    ['more than 50 recipients in all', { ...base, to: Array.from({ length: 30 }, (_, i) => `t${i}@example.com`), cc: Array.from({ length: 21 }, (_, i) => `c${i}@example.com`) }],
    ['a subject that breaks its header line', { ...base, subject: 'Friday\r\nBcc: x@example.com' }],
    ['an empty subject', { ...base, subject: '' }],
    ['a subject over 200 characters', { ...base, subject: 'x'.repeat(201) }],
    ['an empty body', { ...base, body_markdown: '' }],
    ['a body over 10,000 characters', { ...base, body_markdown: 'x'.repeat(10_001) }],
    ['a reply id without angle brackets', { ...base, in_reply_to: 'abc@mail.example.com' }],
    ['a reply id that is not a Message-ID', { ...base, in_reply_to: '<abc>' }],
    ['a bcc', { ...base, bcc: ['x@example.com'] }],
    ['a sender the model chose', { ...base, from: 'someone@example.com' }],
  ] as const)('rejects %s', (_shape, args) => {
    expect(sendAgentMailArgsSchema.safeParse(args).success).toBe(false);
  });
});
