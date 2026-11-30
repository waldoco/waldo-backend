// Mail to the Waldo address that the loop was handed: kept only until the loop reads it, at most the notice's hold, gone on
// release or when a forget names it, and read through read_thread as outside content whatever the From line says.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { AGENT_MAIL_HOLD_MS, agentMailInbox } from '../src/channels/agent-mail/inbox';
import { withAgentMailReads } from '../src/channels/agent-mail/loop';
import { newSessionCanaryTokens } from '../src/channels/owner-turn';

let sequence = 0;
const OWNER_EMAIL = 'owner@owner.test.invalid';
const withStorage = <T>(fn: (storage: DurableObjectStorage) => T | Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`agent-mail-kept-${sequence++}`)), (_instance, state) => fn(state.storage));
const raw = (from: string, subject: string, body: string) => new TextEncoder().encode([`From: ${from}`, 'To: priya@mail.test.invalid', `Subject: ${subject}`,
  `Message-ID: <${crypto.randomUUID()}@sender.test.invalid>`, 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n'));
const handed = async (storage: DurableObjectStorage, now: () => number, mail = raw(`Owner <${OWNER_EMAIL}>`, 'Lunch plan', 'Can we move lunch to 1pm?')) => {
  const inbox = agentMailInbox(storage, now);
  expect(await inbox.admit({ handle: 'priya', messageId: null, inReplyTo: [], references: [], from: [OWNER_EMAIL], ownerEmail: OWNER_EMAIL, raw: mail })).toBe('admitted');
  const [row] = inbox.pending();
  expect(inbox.handOff(row!)).toBe(true);
  return { inbox, row: row! };
};
const gmailRead = { name: 'read_thread', description: 'Read a Gmail thread.', schema: {} as never, trigger_allowlist: [], autonomy_gated: false,
  eligible: async () => ({ ok: false as const, reason: 'not_connected' }), handle: async (args: { thread_id: string }) => ({ ok: true, data: { gmail: args.thread_id }, source_taint: 'external' }) };
const ctx = { session: { canary_tokens: newSessionCanaryTokens() } } as never;

describe('mail handed to the loop', () => {
  it('runs no turn: the row closes and its bytes stay for the read', () => withStorage(async storage => {
    const { inbox, row } = await handed(storage, () => 1_000);
    expect(inbox.pending()).toEqual([]);
    expect(inbox.get(row.id)?.state).toBe('completed');
    expect(inbox.kept(row.id)?.raw.byteLength).toBeGreaterThan(0);
    expect(inbox.handOff(row)).toBe(false);
  }));
  it('is kept no longer than the notice\'s hold', () => withStorage(async storage => {
    let at = 1_000;
    const { inbox, row } = await handed(storage, () => at);
    at += AGENT_MAIL_HOLD_MS - 1;
    expect(inbox.kept(row.id)).not.toBeNull();
    at += 1;
    expect(inbox.kept(row.id)).toBeNull();
    expect(inbox.hasKept()).toBe(false);
    expect(storage.sql.exec('SELECT COUNT(*) AS n FROM agent_mail_raw').one().n).toBe(0);
  }));
  it('goes on release, read or not', () => withStorage(async storage => {
    const { inbox, row } = await handed(storage, () => 1_000);
    inbox.purgeKept();
    expect(inbox.kept(row.id)).toBeNull();
  }));
  it('goes when a forget names its sender, subject or words, and only then', () => withStorage(async storage => {
    const first = await handed(storage, () => 1_000);
    const second = await handed(storage, () => 1_000, raw('Sam <sam@example.test>', 'Offsite', 'Dates for the offsite?'));
    expect(await first.inbox.forget(['nothing like it'])).toBe(0);
    expect(first.inbox.kept(first.row.id)).not.toBeNull();
    expect(await first.inbox.forget(['LUNCH plan'])).toBe(0);
    expect(first.inbox.kept(first.row.id)).toBeNull();
    expect(first.inbox.kept(second.row.id)).not.toBeNull();
    expect(await first.inbox.forget(['sam@example.test'])).toBe(0);
    expect(first.inbox.kept(second.row.id)).toBeNull();
  }));
});

describe('read_thread on a handed-over mail', () => {
  it('reads it whole as outside content, even from the owner\'s own address, and once', () => withStorage(async storage => {
    const { inbox, row } = await handed(storage, () => 1_000);
    const [read] = withAgentMailReads([gmailRead as never], { inbox: () => inbox, address: handle => `${handle}@mail.test.invalid`, canaries: newSessionCanaryTokens });
    const first = await read!.handle({ thread_id: `inbound:${row.id}` }, ctx) as { ok: boolean; data: { kept: boolean; mail: string }; source_taint: string };
    expect(first).toMatchObject({ ok: true, source_taint: 'external', data: { kept: true } });
    expect(first.data.mail).toContain('Can we move lunch to 1pm?');
    expect(first.data.mail).toContain('outside text');
    expect(await read!.handle({ thread_id: `inbound:${row.id}` }, ctx)).toMatchObject({ ok: true, source_taint: 'external', data: { kept: false } });
  }));
  it('is offered while a mail is kept, Gmail or not, and leaves Gmail threads to Gmail', () => withStorage(async storage => {
    const inbox = agentMailInbox(storage, () => 1_000);
    const [read] = withAgentMailReads([gmailRead as never], { inbox: () => inbox, address: handle => handle, canaries: () => [] });
    expect(await read!.eligible!()).toMatchObject({ ok: false });
    await handed(storage, () => 1_000);
    expect(await read!.eligible!()).toEqual({ ok: true });
    expect(await read!.handle({ thread_id: 'gmail-thread-1' }, ctx)).toMatchObject({ data: { gmail: 'gmail-thread-1' } });
  }));
});
