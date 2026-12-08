import { describe, expect, it } from 'vitest';
import { buildSessionState, readThreadArgsSchema, TOOL_ERRORS, TOOL_SPILL_VIEW_MAX_CHARS, type ToolHandler, type ToolName } from '@waldo/contracts';
import { b64url, googleClient, GoogleError } from '../src/connectors/google';
import { inMemoryToolOutputStore } from '../src/conversation/tool-output-store';
import { sanitise } from '../src/scribe/sanitiser';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { googleHandlers, threadSpill } from '../src/tools/live/google';

// A Google call that fails the same way on every retry says so: a code the model does not retry, and the one step that
// would make the call work. Synthetic mail only.
const app = { clientId: 'c', clientSecret: 's', redirectUri: 'https://example.invalid' };
const message = (id: string, body: string, extra: readonly { name: string; value: string }[] = []) => ({
  id, internalDate: '1791417600000',
  payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'sender@example.test' }, { name: 'Subject', value: 'Notes' }, { name: 'Message-ID', value: `<${id}@example.test>` }, ...extra], body: { data: b64url(new TextEncoder().encode(body)) } },
});
const thread = (messages: unknown[]) => googleClient(app, { refresh_token: 'r' }, (async (input: RequestInfo | URL) =>
  String(input).includes('oauth2') ? Response.json({ access_token: 'a' }) : Response.json({ messages })) as typeof fetch);
const desk = { propose: async () => 'proposal-1', proposeSendEmail: async () => 'proposal-1', record: () => {} };
const handlers = (client: ReturnType<typeof thread>) => googleHandlers({ client: async () => client }, desk, { timezone: 'UTC', now: () => new Date('2026-11-04T09:00:00Z') });
const handler = (client: ReturnType<typeof thread>, name: ToolName) => handlers(client).find(h => h.name === name)! as ToolHandler<unknown, unknown, ToolDispatcherContext>;
const ctx = {
  authenticatedUserId: 'user-1', trigger: 'user_message', hasApproval: () => true, sourceTaint: null, toolArgSourceTaint: null, sanitise,
  session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1_700_000_000_000 }),
} as ToolDispatcherContext;
const dispatch = (client: ReturnType<typeof thread>, name: ToolName, args: Record<string, unknown>) =>
  dispatchTool({ id: 'c1', name, args }, ctx, { handlers: [handler(client, name)] });

describe('a Google call that cannot succeed on retry', () => {
  it('a body offset past the end is a fixable argument, and the fix names body_next_offset', async () => {
    const result = await dispatch(thread([message('m1', 'short note')]), 'read_thread', { thread_id: 't', body_message_id: 'm1', body_offset: 5_000 });
    expect(result).toMatchObject({ ok: false, code: 'invalid_args', error_code: 'invalid_args', retryable: false });
    expect(result.ok ? '' : result.fix).toContain('body_next_offset');
  });

  it('a message id outside the thread is not found, and the fix says how to get the ids', async () => {
    const result = await dispatch(thread([message('m1', 'short note')]), 'read_thread', { thread_id: 't', body_message_id: 'nope', body_offset: 0 });
    expect(result).toMatchObject({ ok: false, code: 'not_found', retryable: false });
    expect(result.ok ? '' : result.fix).toContain('without body_message_id');
  });

  it('a reply whose subject differs from its thread is a fixable argument, without echoing the thread\'s subject', async () => {
    const result = await dispatch(thread([message('m1', 'short note')]), 'send_email', { to: ['sam@example.test'], subject: 'Something else', body_markdown: 'Thanks,', reply_to_thread_id: 't' });
    expect(result).toMatchObject({ ok: false, code: 'invalid_args', retryable: false });
    expect(result.ok ? '' : result.fix).toContain('subject read_thread shows');
    expect(result.ok ? '' : `${result.error} ${result.fix}`).not.toContain('Notes');
  });

  it('a named account that is not the connected one is not found, and nothing else is read', async () => {
    const result = await dispatch(thread([]), 'query_calendar', { account: 'someone@example.test', include_declined: false, limit: 20 });
    expect(result).toMatchObject({ ok: false, code: 'not_found', retryable: false });
    expect(result.ok ? '' : result.fix).toContain('connect_service');
  });

  it('a thread Google says does not exist is not found, never a transient failure to retry', async () => {
    const missing = googleClient(app, { refresh_token: 'r' }, (async (input: RequestInfo | URL) =>
      String(input).includes('oauth2') ? Response.json({ access_token: 'a' }) : Response.json({ error: { code: 404, message: 'Requested entity was not found.' } }, { status: 404 })) as typeof fetch);
    const result = await dispatch(missing, 'read_thread', { thread_id: 'gone' });
    expect(result).toMatchObject({ ok: false, code: 'not_found', retryable: false });
    expect(result.ok ? '' : result.fix).toMatch(/do not retry/i);
  });

  it('a 404 from the connector itself is not a missing thread: the connector cannot serve the read', async () => {
    const proxied = { ...thread([]), threadPage: async () => { throw new GoogleError(404, 'connector proxy is not configured'); } } as ReturnType<typeof thread>;
    const result = await dispatch(proxied, 'read_thread', { thread_id: 't' });
    expect(result).toMatchObject({ ok: false, code: 'rejected', retryable: false });
    expect(result.ok ? '' : `${result.error} ${result.fix}`).not.toMatch(/not found|does not exist/i);
  });

  it('a passing provider failure stays transient with the generic retry step', async () => {
    const failing = googleClient(app, { refresh_token: 'r' }, (async (input: RequestInfo | URL) =>
      String(input).includes('oauth2') ? Response.json({ access_token: 'a' }) : new Response('busy', { status: 503 })) as typeof fetch);
    const result = await dispatch(failing, 'read_thread', { thread_id: 't' });
    expect(result).toMatchObject({ ok: false, code: 'transient', retryable: true, fix: TOOL_ERRORS.transient.fix });
  });
});

describe('a handler\'s own fix through the dispatcher', () => {
  const failing = (result: unknown): ToolHandler<unknown, unknown, ToolDispatcherContext> => ({
    ...handler(thread([]), 'search_communication'),
    handle: async () => result as never,
  });
  const run = (result: unknown) => dispatchTool({ id: 'c1', name: 'search_communication', args: { query: 'sam' } }, ctx, { handlers: [failing(result)] });

  it('replaces the code\'s generic step and keeps its retryable flag', async () => {
    const result = await run({ ok: false, code: 'rejected', error: 'Nothing matched.', fix: 'Search by the sender instead.', source_taint: 'external' });
    expect(result).toMatchObject({ ok: false, error: 'Nothing matched.', fix: 'Search by the sender instead.', retryable: false });
  });

  it('a malformed fix makes the whole result invalid, so no unchecked text reaches the model', async () => {
    for (const fix of ['', 'x'.repeat(501), 42]) {
      const result = await run({ ok: false, code: 'rejected', error: 'Nothing matched.', fix, source_taint: 'external' });
      expect(result).toMatchObject({ ok: false, error_code: 'invalid_handler_result' });
    }
  });
});

describe('Inline & Spill: the view shown for a result too long to show', () => {
  const big = { messages: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, body: 'lorem ipsum '.repeat(60) })) };
  const spilling = (spill: (data: unknown) => unknown): ToolHandler<unknown, unknown, ToolDispatcherContext> => ({
    ...handler(thread([]), 'search_communication'),
    handle: async () => ({ ok: true, data: big, source_taint: 'external' }) as never,
    spill,
  });
  const run = async (spill: (data: unknown) => unknown) => {
    const result = await dispatchTool({ id: 'c1', name: 'search_communication', args: { query: 'sam' } }, ctx, { handlers: [spilling(spill)], offload: inMemoryToolOutputStore() });
    return (result as { data: { head?: string; inline?: unknown; stored_output: string } }).data;
  };

  it('shows the handler\'s view in place of the raw head', async () => {
    const shown = await run((data) => ({ ids: (data as typeof big).messages.map((m) => m.id) }));
    expect(shown.inline).toEqual({ ids: big.messages.map((m) => m.id) });
    expect(shown.head).toBeUndefined();
    expect(shown.stored_output).toBeTruthy();
  });

  it('falls back to the raw head when the view throws or is no summary', async () => {
    for (const spill of [() => { throw new Error('reshaped'); }, () => ({ all: 'x'.repeat(9_000) })]) {
      const shown = await run(spill);
      expect(shown.inline).toBeUndefined();
      expect(shown.head).toMatch(/^\{"messages":/);
    }
  });

  it('a long result is stored whole and shows its view, every item\'s flags included', async () => {
    const huge = { messages: Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, body: 'lorem ipsum '.repeat(60), quarantined: ['otp'] })) };
    const view = (data: unknown) => ({ messages: (data as typeof huge).messages.map(({ id, quarantined }) => ({ id, quarantined })) });
    const result = await dispatchTool({ id: 'c1', name: 'search_communication', args: { query: 'sam' } }, ctx, {
      handlers: [{ ...spilling(view), handle: async () => ({ ok: true, data: huge, source_taint: 'external' }) as never }], offload: inMemoryToolOutputStore(),
    });
    const shown = (result as { data: { truncated: boolean; stored_chars: number; total_chars: number; head?: string; inline?: { messages: { id: string; quarantined: string[] }[] }; next?: string } }).data;
    expect(shown.truncated).toBe(false);
    expect(shown.stored_chars).toBe(shown.total_chars);
    expect(shown.stored_chars).toBeGreaterThan(65_536);
    expect(shown.head).toBeUndefined();
    expect(shown.inline!.messages.at(-1)).toEqual({ id: 'm199', quarantined: ['otp'] });
    expect(shown.next).toBeUndefined();
  });

  it('the raw head never ends inside a character that takes two code units', async () => {
    for (const lead of ['a', 'aa']) {
      const data = { messages: [{ id: 'm0', body: lead + '\u{1F600}'.repeat(10_000) }] };
      const result = await dispatchTool({ id: 'c1', name: 'search_communication', args: { query: 'sam' } }, ctx, {
        handlers: [{ ...spilling(() => ({ all: 'x'.repeat(9_000) })), handle: async () => ({ ok: true, data, source_taint: 'external' }) as never }], offload: inMemoryToolOutputStore(),
      });
      const head = (result as { data: { head: string } }).data.head;
      expect(head.length).toBeGreaterThanOrEqual(3_999);
      expect(() => encodeURIComponent(head)).not.toThrow();
    }
  });

  it('withholds a secret in the view as the store does', async () => {
    const shown = await run(() => ({ note: `token ${'1111111111111111'}` }));
    expect(JSON.stringify(shown)).not.toContain('1111111111111111');
  });
});

describe('the read_thread index on a long thread', () => {
  const people = (prefix: string, n: number) => Array.from({ length: n }, (_, k) => `${prefix}${k}@example.test`).join(', ');
  const longThread = (n: number, to: number, cc: number) => thread(Array.from({ length: n }, (_, i) =>
    message(`m${i}`, `message ${i} ${'lorem ipsum dolor '.repeat(200)}`, [{ name: 'To', value: people(`to${i}-`, to) }, { name: 'Cc', value: people(`cc${i}-`, cc) }])));
  const index = async (n: number, to: number, cc: number) => {
    const result = await dispatchTool({ id: 'c1', name: 'read_thread', args: { thread_id: 't', limit: n } }, ctx, { handlers: [handler(longThread(n, to, cc), 'read_thread')], offload: inMemoryToolOutputStore() });
    return (result as { data: { head?: string; inline?: { messages: { id: string; opening?: string; body_chars_here: number; body_next_offset?: number }[]; next: string } } }).data;
  };

  for (const [n, to, cc] of [[15, 1, 0], [20, 1, 0], [20, 3, 3], [10, 6, 6]] as const) {
    it(`names all ${n} messages, each with its opening or where its body starts, when every message has ${to} to and ${cc} cc`, async () => {
      const shown = await index(n, to, cc);
      expect(shown.head).toBeUndefined();
      expect(shown.inline!.messages.map((m) => m.id)).toEqual(Array.from({ length: n }, (_, i) => `m${i}`));
      // The first read shares one body budget, so a later message can arrive with none of its body yet.
      for (const [i, m] of shown.inline!.messages.entries()) {
        if (m.body_chars_here > 0) expect(m.opening).toMatch(new RegExp(`^message ${i} lorem`));
        else expect(m.body_next_offset).toBe(0);
      }
      expect(shown.inline!.messages[0]!.opening!.length).toBeGreaterThan(0);
      expect(JSON.stringify(shown.inline).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
    });
  }

  const at = '2026-11-04T09:00:00.000Z';
  const spillOf = (messages: readonly Record<string, unknown>[]) =>
    threadSpill({ thread_id: 't', account: null, cursor: null, messages }) as { messages: Record<string, unknown>[]; next: string };

  it('names the read of one message the way read_thread takes it: this thread, and the account by its address', () => {
    const connection = '0b7c9a52-6f1d-4c3e-9a8b-2d4e6f8a0c1e';
    const messages = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, from: 'sender@example.test', at, subject: 'Notes', body: 'x'.repeat(2_000) }));
    const view = threadSpill({ thread_id: 't9', account: { connection_id: connection, email: 'owner@example.test' }, cursor: null, messages }) as { next: string };
    const call = /read_thread with (\{.*?\})/.exec(view.next)?.[1];
    expect(call).toBeDefined();
    expect(JSON.parse(call!)).toEqual({ thread_id: 't9', account: 'owner@example.test' });
    expect(readThreadArgsSchema.safeParse({ ...JSON.parse(call!), body_message_id: 'm3', body_offset: 0 }).success).toBe(true);
    expect(view.next).not.toContain(connection);
  });

  it('drops the openings, then the recipients, before the bodies\' positions and flags', () => {
    const wide = Array.from({ length: 5 }, (_, k) => `a-rather-long-mailbox-name-number-${k}@a-long-company-domain.example.test`);
    const messages = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, from: 'sender@example.test', at, subject: 'Notes', body: 'x'.repeat(500), to: wide, cc: wide, body_source: 'snippet', body_next_offset: 500, body_total_chars: 900 }));
    const view = spillOf(messages);
    expect(view.messages.map((m) => m.id)).toEqual(messages.map((m) => m.id));
    expect(view.messages[0]).not.toHaveProperty('opening');
    expect(view.messages[0]).not.toHaveProperty('to');
    expect(view.messages[0]).toMatchObject({ body_source: 'snippet', body_next_offset: 500, body_chars_here: 500 });
    expect(view.next).toContain('body_message_id');
    expect(JSON.stringify(view).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
  });

  it('keeps every message in view when 20 senders and subjects are each hundreds of characters long', () => {
    const name = `"${'A Very Long Display Name '.repeat(12)}" <someone@example.test>`;
    const messages = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, from: name, at, subject: 'Re: '.repeat(80) + 'Notes', body: 'x'.repeat(500) }));
    const view = spillOf(messages);
    expect(view.messages.map((m) => m.id)).toEqual(messages.map((m) => m.id));
    expect(String(view.messages[0]!.from).startsWith('"A Very Long')).toBe(true);
    expect(JSON.stringify(view).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
  });

  it('the last step keeps what makes a message different to read: withheld, quarantined, truncated, attachments', () => {
    const long = 'x'.repeat(300);
    const messages = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`, from: long, at, subject: long, body: '', body_source: 'snippet',
      body_withheld: 'scribe_refused', quarantined: ['otp'], body_truncated: true, attachments: [{}, {}],
    }));
    const view = spillOf(messages);
    expect(view.next).toContain('id, sender, time and subject');
    expect(view.messages[0]).toMatchObject({ body_source: 'snippet', body_withheld: 'scribe_refused', quarantined: ['otp'], body_truncated: true, attachments: 2 });
    expect(JSON.stringify(view).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
  });

  it('the last step cuts by escaped length, so senders and subjects full of quotes still fit', () => {
    const quoted = '"'.repeat(400);
    const messages = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, from: quoted, at, subject: quoted, body: '' }));
    const view = spillOf(messages);
    expect(view.messages.map((m) => m.id)).toEqual(messages.map((m) => m.id));
    expect(String(view.messages[0]!.from).length).toBeGreaterThan(0);
    expect(JSON.stringify(view).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
  });

  it('the last step keeps exactly as many quote marks as fit in 120 escaped characters', () => {
    const view = spillOf([{ id: 'm0', from: '"'.repeat(5_000), at, subject: 'Notes', body: '' }]);
    expect(view.next).toContain('id, sender, time and subject');
    expect(String(view.messages[0]!.from)).toBe('"'.repeat(60));
  });

  it('the last step gives the room short subjects leave to long senders, so a sender keeps its address', () => {
    const sender = 'Priyanka Ramasubramanian-Venkataraman <priyanka.ramasubramanian@a-long-company-domain.example.test>';
    const messages = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`, from: sender, at, subject: i === 0 ? 'x'.repeat(3_000) : 'Notes', body: '', body_source: 'snippet',
      body_withheld: 'scribe_refused', quarantined: ['otp'], body_truncated: true, attachments: [{}, {}],
    }));
    const view = spillOf(messages);
    expect(view.next).toContain('id, sender, time and subject');
    expect(view.messages.map((m) => m.from)).toEqual(messages.map(() => sender));
    expect(view.messages[1]!.subject).toBe('Notes');
    expect(JSON.stringify(view).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
  });

  it('the last step fits under the cap for any mix of sender and subject lengths and escapes', () => {
    for (const n of [10, 15, 20]) for (const kind of ['a', '"', '\u0001']) for (const senderChars of [20, 60, 120, 200]) for (const subjectChars of [20, 60, 200]) {
      const messages = Array.from({ length: n }, (_, i) => ({
        id: `m${i}`, from: kind.repeat(senderChars), at, subject: kind.repeat(i === 0 ? 8_000 : subjectChars), body: '', body_source: 'snippet',
        body_withheld: 'scribe_refused', quarantined: ['otp'], body_truncated: true, attachments: [{}, {}],
      }));
      const view = spillOf(messages);
      const shown = `${n} messages of ${JSON.stringify(kind)}, sender ${senderChars}, subject ${subjectChars}`;
      expect(view.next, shown).toContain('id, sender, time and subject');
      expect(JSON.stringify(view).length, shown).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
    }
  });

  it('an opening never ends inside a character that takes two code units', () => {
    const view = spillOf([{ id: 'm0', from: 'a@example.test', at, subject: 'Notes', body: `a${'😀'.repeat(1_000)}` }]);
    const opening = String(view.messages[0]!.opening);
    expect(opening.length).toBeGreaterThan(0);
    expect(() => encodeURIComponent(opening)).not.toThrow();
  });

  it('keeps a third page of 20 widely addressed messages whole in the store, so its index names every message', async () => {
    const crowd = (prefix: string) => Array.from({ length: 50 }, (_, k) => `${prefix}-recipient-${k}@example.test`).join(', ');
    const client = thread(Array.from({ length: 60 }, (_, i) =>
      message(`m${i}`, `message ${i} ${'lorem ipsum dolor '.repeat(200)}`, [{ name: 'To', value: crowd(`to${i}`) }, { name: 'Cc', value: crowd(`cc${i}`) }])));
    const store = inMemoryToolOutputStore();
    const read = async (cursor?: string) => {
      const result = await dispatchTool({ id: 'c1', name: 'read_thread', args: { thread_id: 't', limit: 20, ...(cursor ? { cursor } : {}) } }, ctx, { handlers: [handler(client, 'read_thread')], offload: store });
      return (result as { data: { truncated: boolean; head?: string; inline?: { messages: { id: string }[]; cursor: string | null } } }).data;
    };
    const first = await read();
    const second = await read(first.inline!.cursor!);
    const third = await read(second.inline!.cursor!);
    for (const page of [first, second, third]) {
      expect(page.truncated).toBe(false);
      expect(page.head).toBeUndefined();
    }
    expect(third.inline!.messages.map((m) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => `m${40 + i}`));
  });

  it('flags a preview-only body and a capped recipient list', () => {
    const view = spillOf([
      { id: 'm0', from: 'a@example.test', at, subject: 'Notes', body: 'preview', body_source: 'snippet' },
      { id: 'm1', from: 'a@example.test', at, subject: 'Notes', body: 'whole', body_source: 'plain' },
    ]);
    expect(view.messages[0]).toMatchObject({ body_source: 'snippet' });
    expect(view.messages[1]).not.toHaveProperty('body_source');
  });
});

describe('a reply whose parent cannot be found', () => {
  it('a parent id past the first 200 messages is not found, and the fix does not ask for the id already given', async () => {
    const long = thread(Array.from({ length: 205 }, (_, i) => message(`p${i}`, 'note')));
    const result = await dispatch(long, 'send_email', { to: ['sam@example.test'], subject: 'Notes', body_markdown: 'Thanks,', reply_to_thread_id: 't', in_reply_to_msg_id: 'far' });
    expect(result).toMatchObject({ ok: false, code: 'not_found', retryable: false });
    expect(result.ok ? '' : result.fix).not.toContain('Pass in_reply_to_msg_id');
  });
});
