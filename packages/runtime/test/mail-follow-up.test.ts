import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { loopBook, loopsSection } from '../src/channels/loops';
import { updateBook } from '../src/channels/update-cards';
import type { GoogleClient } from '../src/connectors/google';
// A newer message on an observed thread replaces the pointer and detaches it from the old card, so the next record owns it.
const observeMail = (sql: SqlStorage, source_ref: string, thread_id: string, detail: string, at: number, message_id = source_ref) => {
  const book = updateBook(sql);
  sql.exec('INSERT INTO observed_mail (source_ref, thread_id, observed_at, message_id) VALUES (?, ?, ?, ?) ON CONFLICT (source_ref) DO UPDATE SET observed_at = excluded.observed_at, message_id = excluded.message_id, judged = 0, update_id = NULL WHERE observed_mail.message_id != excluded.message_id AND observed_mail.observed_at <= excluded.observed_at', source_ref, thread_id, at, message_id);
  book.record('2026-10-03', at, [{ source: 'mail', kind: 'new', source_ref, source_message_id: message_id, detail }], null);
};

it('treats changed due times as a new occurrence and survives book reconstruction', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-follow-up-due-change')), (_instance, state) => {
    const sql = state.storage.sql;
    observeMail(sql, 'mail:thread', 'thread', '{"subject":"Deadline changed"}', 1);
    let book = loopBook(sql, { now: () => 2, newId: () => '1' });
    const first = book.open({ title: 'Check review', due: '2026-10-03T10:00', source_ref: 'mail:thread' });
    book.claimReview({ loopId: first.id, due: first.due!, sourceRef: 'mail:thread', timezone: 'UTC', messageId: 'mail:thread' });
    book = loopBook(sql, { now: () => 3, newId: () => '2' });
    expect(book.reviewDue('2026-10-03T10:00')).toHaveLength(0);
    const changed = book.open({ title: 'Check review', due: '2026-10-03T12:00', source_ref: 'mail:thread' });
    expect(changed.id).toBe(first.id);
    expect(book.reviewDue('2026-10-03T11:00')).toHaveLength(0);
    expect(book.reviewDue('2026-10-03T12:00')).toHaveLength(1);
  });
});

it('a newer message invalidates pending source text even with the same deadline', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-newer-evidence')), (_i, state) => {
    const loops = loopBook(state.storage.sql, { now: () => 3, newId: () => 'newer' });
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Review at 10"}', 1, 'm1');
    const loop = loops.open({ title: 'Review', due: '2026-10-03T10:00', source_ref: 'mail:t1' });
    const r = { loopId: loop.id, due: loop.due!, sourceRef: 'mail:t1', timezone: 'UTC', messageId: 'm1' };
    loops.claimReview(r);
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Cancelled"}', 2, 'm2');
    expect(loops.reviewEligible(r, 'UTC')).toBe(false);
    expect(loops.reviewDue('2026-10-03T10:00')[0]?.source_detail).toContain('Cancelled');
    expect(loops.reviewEligible({ ...r, messageId: 'm2' }, 'Asia/Kolkata')).toBe(false);
  });
});

it('retries a known pre-send denial with the same frozen intent and never retries uncertain sends', async () => {
  const { TelegramFinalOutbox } = await import('../src/channels/telegram-final-outbox');
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-blocked-recovery')), async (_i, state) => {
    let now = 1000;
    let allowed = false;
    let sends = 0;
    const outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    const receipt = { loopId: 'o1', due: '2026-10-03T10:00', sourceRef: 'mail:t1', timezone: 'UTC', messageId: 'm1' };
    await outbox.enqueue({ id: 'frozen-mail', trace: 'first-trace', payload: { chat_id: 7, text: 'Have you handled the review?' }, ownerSubject: '7', doName: 'owner-7', mailFollowup: receipt });
    now += 1000;
    const options = { allowed: async () => allowed, send: async () => { sends++; return { message_id: 1, chat: { id: 7 } }; }, settled: async () => {} };
    await outbox.drain(options);
    expect(outbox.records()[0]?.status).toBe('blocked');
    const digest = outbox.records()[0]!.digest;
    allowed = true;
    expect(await outbox.retryBlockedMailFollowup('frozen-mail')).toBe(true);
    expect(outbox.records()[0]?.trace).toBe('first-trace');
    expect(outbox.records()[0]?.digest).toBe(digest);
    now += 1000; await outbox.drain(options); await outbox.drain(options);
    expect(sends).toBe(1);
    expect(await outbox.retryBlockedMailFollowup('frozen-mail')).toBe(false);
    await outbox.enqueue({ id: 'uncertain-mail', trace: 'second-trace', payload: { chat_id: 7, text: 'Another check' }, ownerSubject: '7', doName: 'owner-7', mailFollowup: { ...receipt, loopId: 'o2' } });
    now += 1000; await outbox.drain({ ...options, send: async () => { throw new Error('network outcome unknown'); } });
    expect(outbox.records()[1]?.status).toBe('quarantined');
    expect(await outbox.retryBlockedMailFollowup('uncertain-mail')).toBe(false);
  });
});

it('keeps per-owner observations isolated and cannot fabricate a source in another owner book', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-other-owner')), (_i, state) => {
    const loops = loopBook(state.storage.sql, { now: () => 1, newId: () => 'other' });
    expect(() => loops.open({ title: 'Other owner task', due: '2026-10-03T10:00', source_ref: 'mail:t1' })).toThrow('unobserved source');
    expect(loops.list()).toEqual([]);
  });
});

it('stores observation pointers only and marks a pointer attached while its loop is open', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-pointer-retention')), (_i, state) => {
    const loops = loopBook(state.storage.sql, { now: () => 2, newId: () => 'retention' });
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Synthetic source"}', 1, 'm1');
    expect(state.storage.sql.exec<{ name: string }>('PRAGMA table_info(observed_mail)').toArray().map(c => c.name)).not.toContain('detail');
    const attached = () => state.storage.sql.exec<{ attached: number }>('SELECT attached FROM observed_mail WHERE source_ref = ?', 'mail:t1').one().attached;
    const loop = loops.open({ title: 'Check source', due: '2026-10-03T10:00', source_ref: 'mail:t1' });
    expect(attached()).toBe(1);
    loops.close(loop.id, 'done');
    expect(attached()).toBe(0);
    expect(state.storage.sql.exec('SELECT 1 FROM update_cards').toArray()).toHaveLength(1);
  });
});

it.each(['done', 'dropped', 'deadline', 'timezone'])('suppresses frozen work invalidated before delivery: %s', async mode => {
  const { TelegramFinalOutbox } = await import('../src/channels/telegram-final-outbox');
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`mail-stale-${mode}`)), async (_i, state) => {
    const loops = loopBook(state.storage.sql, { now: () => 1, newId: () => mode });
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Review by 10"}', 1, 'm1');
    const loop = loops.open({ title: 'Review', due: '2026-10-03T10:00', source_ref: 'mail:t1' });
    const receipt = { loopId: loop.id, due: loop.due!, sourceRef: 'mail:t1', timezone: 'UTC', messageId: 'm1' };
    let now = 1;
    const outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    await outbox.enqueue({ id: 'source-check', trace: 'fixture', ownerSubject: '7', doName: 'owner-7', payload: { chat_id: 7, text: 'Have you handled this?' }, mailFollowup: receipt });
    loops.claimReview(receipt);
    if (mode === 'deadline') loops.open({ title: 'Review', due: '2026-10-03T12:00', source_ref: 'mail:t1' });
    else if (mode === 'done' || mode === 'dropped') loops.close(loop.id, mode);
    let sent = false; now += 1000;
    await outbox.drain({ allowed: async r => loops.reviewEligible(r.mailFollowup!, mode === 'timezone' ? 'Asia/Kolkata' : 'UTC'), send: async () => { sent = true; return { message_id: 1, chat: { id: 7 } }; }, settled: async r => loops.settleReview(r) });
    expect(sent).toBe(false); expect(outbox.records()[0]?.status).toBe('blocked');
  });
});

it('retains a missing-result ACK as unknown and cannot safely re-arm it', async () => {
  const { TelegramFinalOutbox } = await import('../src/channels/telegram-final-outbox');
  const { createTelegramCaller } = await import('../src/channels/telegram-api');
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-missing-ack')), async (_i, state) => {
    let now = 1;
    const loops = loopBook(state.storage.sql, { now: () => now, newId: () => 'ack' });
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Review by 10"}', now, 'm1');
    const loop = loops.open({ title: 'Review', due: '2026-10-03T10:00', source_ref: 'mail:t1' });
    const receipt = { loopId: loop.id, due: loop.due!, sourceRef: 'mail:t1', timezone: 'UTC', messageId: 'm1' };
    const outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    await outbox.enqueue({ id: 'missing-ack', trace: 'fixture', payload: { chat_id: 7, text: 'Have you handled this?' }, ownerSubject: '7', doName: 'owner-7', mailFollowup: receipt });
    loops.claimReview(receipt);
    let sends = 0;
    const caller = createTelegramCaller('synthetic-offline', (async () => { sends++; return Response.json({ ok: true }); }) as typeof fetch);
    now += 1000;
    await outbox.drain({ allowed: async () => true, send: p => caller('sendMessage', p), settled: async r => loops.settleReview(r) });
    expect(outbox.records()[0]?.reason).toBe('egress_blocked');
    expect(await outbox.retryBlockedMailFollowup('missing-ack')).toBe(false);
    expect(loops.reviewDue('2026-10-03T10:00')).toEqual([]);
    expect(state.storage.sql.exec('SELECT delivery_state FROM loop_mail_sources').one()).toEqual({ delivery_state: 'unknown' });
    await outbox.drain({ allowed: async () => true, send: p => caller('sendMessage', p), settled: async r => loops.settleReview(r) });
    expect(sends).toBe(1);
  });
});

it('atomically re-arms a known pre-send denial and its source claim across reconstruction', async () => {
  const { TelegramFinalOutbox } = await import('../src/channels/telegram-final-outbox');
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-atomic-rearm')), async (_i, state) => {
    let now = 1;
    let loops = loopBook(state.storage.sql, { now: () => now, newId: () => 'atomic' });
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Review by 10"}', now, 'm1');
    const loop = loops.open({ title: 'Review', due: '2026-10-03T10:00', source_ref: 'mail:t1' });
    const receipt = { loopId: loop.id, due: loop.due!, sourceRef: 'mail:t1', timezone: 'UTC', messageId: 'm1' };
    let outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    await outbox.enqueue({ id: 'atomic', trace: 'fixture', payload: { chat_id: 7, text: 'Have you handled this?' }, ownerSubject: '7', doName: 'owner-7', mailFollowup: receipt }); loops.claimReview(receipt);
    now += 1000;
    await outbox.drain({ allowed: async () => false, send: async () => { throw new Error('must not send'); }, settled: async r => loops.settleReview(r) });
    expect(loops.reviewDue('2026-10-03T10:00')).toHaveLength(1);
    await outbox.retryBlockedMailFollowup('atomic', work => state.storage.transactionSync(() => { work(); loops.claimReview(receipt); }));
    // Reconstruct immediately after the atomic cutpoint, before alarm rearm or send.
    loops = loopBook(state.storage.sql, { now: () => now, newId: () => 'unused' });
    outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    expect(loops.reviewDue('2026-10-03T10:00')).toEqual([]);
    now += 1000;
    await outbox.drain({ allowed: async () => true, send: async () => ({ message_id: 1, chat: { id: 7 } }), settled: async r => loops.settleReview(r) });
    expect(state.storage.sql.exec('SELECT delivery_state FROM loop_mail_sources').one()).toEqual({ delivery_state: 'delivered' });
  });
});

it('never re-arms a terminal intent whose payload expired', async () => {
  const { TelegramFinalOutbox } = await import('../src/channels/telegram-final-outbox');
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-expired-intent')), async (_i, state) => {
    let now = 1;
    const loops = loopBook(state.storage.sql, { now: () => now, newId: () => 'expired' });
    observeMail(state.storage.sql, 'mail:t1', 't1', '{"subject":"Review by 10"}', now, 'm1');
    const loop = loops.open({ title: 'Review', due: '2026-10-03T10:00', source_ref: 'mail:t1' });
    const outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    await outbox.enqueue({ id: 'expired', trace: 'fixture', payload: { chat_id: 7, text: 'Have you handled this?' }, ownerSubject: '7', doName: 'owner-7', mailFollowup: { loopId: loop.id, due: '2026-10-03T10:00', sourceRef: 'mail:t1', timezone: 'UTC', messageId: 'm1' } });
    loops.claimReview(outbox.records()[0]!.mailFollowup!);
    now += 1000; await outbox.drain({ allowed: async () => false, send: async () => { throw new Error('must not send'); }, settled: async r => loops.settleReview(r) });
    expect(loops.reviewDue('2026-10-03T10:00')).toHaveLength(1);
    now += 86_400_000; await outbox.maintain();
    expect(outbox.records()[0]?.payload.text).toBe('');
    expect(await outbox.retryBlockedMailFollowup('expired')).toBe(false);
    loops.settleReview(outbox.records()[0]!);
    expect(loops.reviewDue('2026-10-03T10:00')).toEqual([]);
    expect(state.storage.sql.exec('SELECT delivery_state FROM loop_mail_sources').one()).toEqual({ delivery_state: 'not_delivered' });
  });
});

it('source-forget KV failure retains pending work for restart and never revives an uncertain send', async () => {
  const { TelegramFinalOutbox, redactMailFollowupEntries, FINAL_OUTBOX_KEY } = await import('../src/channels/telegram-final-outbox');
  const values = new Map<string, unknown>(); let fail = false;
  const kv = { get: <T>(key: string) => structuredClone(values.get(key)) as T | undefined, put: (key: string, value: unknown) => { if (fail) throw new Error('synthetic KV write failure'); values.set(key, structuredClone(value)); } };
  const marker = 'synthetic literal mailbox obligation';
  const receipt = { loopId: 'synthetic-loop', due: '2026-10-03T10:00', sourceRef: 'mail:synthetic-thread', timezone: 'UTC', messageId: 'synthetic-message' };
  const outbox = new TelegramFinalOutbox(kv, () => 1000);
  await outbox.enqueue({ id: 'pending-source', trace: 'pending-source', payload: { chat_id: 42, text: marker }, ownerSubject: '42', doName: 'owner', mailFollowup: receipt });
  await outbox.enqueue({ id: 'uncertain-source', trace: 'uncertain-source', payload: { chat_id: 42, text: marker }, ownerSubject: '42', doName: 'owner', mailFollowup: receipt });
  await outbox.enqueue({ id: 'ordinary', trace: 'ordinary', payload: { chat_id: 42, text: marker }, ownerSubject: '42', doName: 'owner' });
  await outbox.enqueue({ id: 'blocked-source', trace: 'blocked-source', payload: { chat_id: 42, text: marker }, ownerSubject: '42', doName: 'owner', mailFollowup: receipt });
  const rows = outbox.records(); rows[3]!.status = 'blocked'; rows[3]!.reason = 'owner_binding'; rows[3]!.attempts = 0; rows[3]!.settled = true; rows[1]!.status = 'quarantined'; rows[1]!.reason = 'send_unknown'; rows[1]!.attempts = 1; kv.put(FINAL_OUTBOX_KEY, rows);
  fail = true;
  expect(() => redactMailFollowupEntries(kv, [marker], '[forgotten]')).toThrow('synthetic KV write failure');
  expect(new TelegramFinalOutbox(kv).records()[0]).toMatchObject({ status: 'pending', payload: { text: marker } });
  fail = false;
  expect(redactMailFollowupEntries(kv, [marker], '[forgotten]')).toEqual({ rewritten: 3, remaining: 0 });
  const fresh = new TelegramFinalOutbox(kv).records();
  expect(fresh[0]).toMatchObject({ status: 'blocked', reason: 'owner_forget', payload: { text: '[forgotten]' } });
  expect(fresh[1]).toMatchObject({ status: 'quarantined', reason: 'send_unknown', attempts: 1, payload: { text: '[forgotten]' } });
  expect(fresh[2]).toMatchObject({ status: 'pending', payload: { text: marker } });
  expect(await new TelegramFinalOutbox(kv).retryBlockedMailFollowup('pending-source')).toBe(false);
  expect(fresh[3]).toMatchObject({ status: 'blocked', reason: 'owner_forget', attempts: 0, payload: { text: '[forgotten]' } });
  expect(await new TelegramFinalOutbox(kv, () => 1000).retryBlockedMailFollowup('blocked-source')).toBe(false);
});

it('forgotten text cancels a previously released unsent occurrence even when its loop title differs', async () => {
  const { TelegramFinalOutbox, redactMailFollowupEntries } = await import('../src/channels/telegram-final-outbox');
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('mail-forget-released')), async (_i, state) => {
    let now = 1;
    const loops = loopBook(state.storage.sql, { now: () => now, newId: () => 'forgot-released' });
    observeMail(state.storage.sql, 'mail:released', 'released', '{"subject":"Review"}', now, 'released-message');
    const loop = loops.open({ title: 'Neutral review check', due: '2026-10-03T10:00', source_ref: 'mail:released' });
    const outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
    await outbox.enqueue({ id: 'forgot-released', trace: 'fixture', payload: { chat_id: 7, text: 'synthetic forgotten source fact' }, ownerSubject: '7', doName: 'owner-7', mailFollowup: { loopId: loop.id, due: loop.due!, sourceRef: 'mail:released', timezone: 'UTC', messageId: 'released-message' } });
    loops.claimReview(outbox.records()[0]!.mailFollowup!);
    now += 1000; await outbox.drain({ allowed: async () => false, send: async () => { throw new Error('must not send'); }, settled: async r => loops.settleReview(r) });
    expect(loops.reviewDue('2026-10-03T10:00')).toHaveLength(1);
    expect(redactMailFollowupEntries(state.storage.kv, ['synthetic forgotten source fact'], '[forgotten]')).toEqual({ rewritten: 1, remaining: 0 });
    expect(await outbox.retryBlockedMailFollowup('forgot-released')).toBe(false);
    loops.settleReview(outbox.records()[0]!);
    expect(loops.reviewDue('2026-10-03T10:00')).toEqual([]);
    expect(state.storage.sql.exec('SELECT delivery_state FROM loop_mail_sources').one()).toEqual({ delivery_state: 'not_delivered' });
  });
});
