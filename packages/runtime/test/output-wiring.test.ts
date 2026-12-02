import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { TelegramFinalOutbox, type FinalRecord } from '../src/channels/telegram-final-outbox';
import { waldoFirst } from '../src/channels/send-outcomes';
import { breakerDeferral } from '../src/delivery-gate/fences';
import { BREAKER_RUNS_PER_HOUR, runLease } from '../src/tasks/run-lease';
import { ownerOutput, APP_ACTIVITY_PATH, APP_CARD_ANSWER_PATH, APP_CARD_REPLY_PATH, APP_SYNC_HANDSHAKE_PATH } from '../src/output/owner-output';
import { askQuestion, ownerQuestions } from '../src/output/questions';
import { toldToday } from '../src/output/told-today';
import { ENDPOINT_LIMITS_PER_MINUTE } from '../src/output/endpoint-limits';
import { ownerSkills } from '../src/skills/owner-skills';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const RID = '6f1c8a4e-1b2d-4c3e-9f80-0a1b2c3d4e5f';
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(state));
const host = (state: DurableObjectState, wakeLoop = vi.fn()) => ownerOutput({ ctx: state, now: () => T, wakeLoop,
  push: { accessToken: undefined, send: fetch, targets: async () => [], retire: async () => undefined, log: () => undefined },
  schedulePush: async () => undefined, announce: async () => undefined, screens: { jobs: () => ({ open: () => [], cancel: () => false }), claims: () => [], skills: () => ownerSkills(state.storage.sql, () => T), onboarding: () => [], healthHistory: async () => null, form: () => ({ timezone: 'UTC', busy: async () => null, readSeries: async () => null }) } });
const post = (path: string, body: unknown) => new Request(`https://owner${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

describe('a tripped loop breaker holds a message Waldo starts, through the real run lease and outbox', () => {
  it('holds a Waldo-first record until the breaker clears, and lets an answer to the owner go', async () => {
    await inDo('breaker-outbox', async state => {
      let now = T;
      const lease = runLease(state.storage.sql, () => now);
      for (let i = 0; i < BREAKER_RUNS_PER_HOUR; i += 1) { const got = lease.acquire('wake', `r${i}`); if (got.ok) lease.release(got.runId); now += 1; }
      expect(lease.tripped(now)).not.toBeNull();
      const outbox = new TelegramFinalOutbox(state.storage.kv, () => now);
      const base = { trace: 't', payload: { chat_id: 1, text: 'hi' }, ownerSubject: '1', doName: 'o' };
      await outbox.enqueue({ ...base, id: 'waldo-first' });
      await outbox.enqueue({ ...base, id: 'answer', inbox: { id: 'i', runId: 'r', attempt: 'a' } });
      now += 1_000;
      const send = vi.fn(async () => ({ message_id: 1, chat: { id: 1 } }));
      const defer = breakerDeferral(async (_r: FinalRecord) => null, lease, waldoFirst, () => now);
      for (let i = 0; i < 3; i += 1) await outbox.drain({ allowed: async () => true, send, defer, settled: async () => undefined });
      const byId = new Map(outbox.records().map(r => [r.id, r]));
      expect(byId.get('answer')?.status).toBe('delivered');
      expect(byId.get('waldo-first')?.status).toBe('pending');
      expect(byId.get('waldo-first')!.dueAt).toBe(lease.tripped(now)!.until);
    });
  });
});

describe('owner output routes and writes', () => {
  it('settled records and app writes become told rows; a reaction lands on the message it names', async () => {
    await inDo('output-writes', async state => {
      const out = host(state);
      out.settled({ id: 'r1', trace: 't', payload: { chat_id: 1, text: 'Brief' }, digest: 'd', ownerSubject: '1', doName: 'o', dueAt: 0, createdAt: T, attempts: 1,
        status: 'delivered', deliveredAt: T, providerMessageIds: ['wamid.1'] } as FinalRecord, 'whatsapp');
      out.appWritten('app-msg-1', 'Nudge', T + 1);
      out.reaction({ surface: 'whatsapp', message_id: 'r', target_id: 'wamid.1', emoji: '🔥', at: T + 2 });
      out.appRated('app-msg-1', 'down');
      const rows = toldToday(state.storage.sql).since(T);
      expect(rows.map(r => [r.id, r.refersTo]).sort()).toEqual([['outbox:r1', null], ['app:app-msg-1', null], ['whatsapp:reaction:r', 'outbox:r1'], [`app:rating:app-msg-1:${T}`, 'app:app-msg-1']].sort());
    });
  });
  it('serves the handshake and the activity log; ignores paths that are not its own', async () => {
    await inDo('output-reads', async state => {
      const out = host(state);
      toldToday(state.storage.sql).recordWaldo({ id: 'act', at: T, surface: null, kind: 'declined', text: 'reply to Leon', reason: 'he asked for quiet' });
      const handshake = await (await out.route(new Request(`https://owner${APP_SYNC_HANDSHAKE_PATH}`, { headers: { 'x-waldo-app-contract': 'health=5,chat=7' } }), APP_SYNC_HANDSHAKE_PATH))!.json() as { update_recommended: boolean };
      expect(handshake.update_recommended).toBe(true);
      const page = await (await out.route(new Request(`https://owner${APP_ACTIVITY_PATH}`), APP_ACTIVITY_PATH))!.json() as { items: { id: string; reason: string }[] };
      expect(page.items.map(i => [i.id, i.reason])).toEqual([['act', 'he asked for quiet']]);
      expect(await out.route(new Request('https://owner/app/v1/chat'), '/app/v1/chat')).toBeNull();
    });
  });
  it('a card answer resumes once and wakes the loop; a reply is told against its card; card actions are rate-limited', async () => {
    await inDo('output-cards', async state => {
      const wakeLoop = vi.fn(), out = host(state, wakeLoop), sql = state.storage.sql;
      askQuestion({ questions: ownerQuestions(sql), told: toldToday(sql) }, { id: 'q1', at: T, question: 'Which calendar?', options: [{ id: 'w', label: 'Work' }, { id: 'h', label: 'Home' }], waiter: { kind: 'run', runId: 'r' }, surface: 'app' });
      const ask = (body: unknown) => out.route(post(APP_CARD_ANSWER_PATH, body), APP_CARD_ANSWER_PATH).then(r => r!.json());
      expect(await ask({ question_id: 'q1', request_id: RID, answer: { option_id: 'w' } })).toEqual({ state: 'resumed' });
      expect(await ask({ question_id: 'q1', request_id: RID, answer: { option_id: 'h' } })).toEqual({ state: 'already_answered' });
      expect(wakeLoop).toHaveBeenCalledTimes(1);
      expect((await out.route(post(APP_CARD_ANSWER_PATH, { bad: 1 }), APP_CARD_ANSWER_PATH))!.status).toBe(400);
      expect(await (await out.route(post(APP_CARD_REPLY_PATH, { card: { kind: 'question', id: 'q1' }, text: 'and move it later', request_id: RID }), APP_CARD_REPLY_PATH))!.json()).toEqual({ state: 'accepted' });
      expect(toldToday(sql).since(T).find(r => r.id === `card-reply:${RID}`)?.refersTo).toBe('question:q1');
      let last: Response | null = null;
      for (let i = 0; i < ENDPOINT_LIMITS_PER_MINUTE.card_action; i += 1) last = await out.route(post(APP_CARD_REPLY_PATH, { card: { kind: 'approval', id: 'p' }, text: 'x', request_id: RID }), APP_CARD_REPLY_PATH);
      expect(last!.status).toBe(429);
      expect(last!.headers.get('retry-after')).toBeTruthy();
    });
  });
  it('the socket route needs an upgrade, and a connect is accepted with the hibernation API', async () => {
    await inDo('output-socket', async state => {
      const out = host(state);
      expect((await out.route(new Request('https://owner/app/v1/sync/socket'), '/app/v1/sync/socket'))!.status).toBe(426);
      const response = (await out.route(new Request('https://owner/app/v1/sync/socket', { headers: { upgrade: 'websocket' } }), '/app/v1/sync/socket'))!;
      expect(response.status).toBe(101);
      expect(state.getWebSockets('app-sync')).toHaveLength(1);
      expect(await out.requestSync(['chat'])).toBe('socket');
    });
  });
});

describe('the forget purge reaches lane C\'s tables through OwnerDO', () => {
  it('told_today and owner_questions are in forgetStores once they exist, and a forget clears them', async () => {
    const { OwnerDO } = await import('../src/channels/owner-do');
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('output-forget-stores')), async (_i, state) => {
      const owner = new OwnerDO(state, { ...env, TELEGRAM_BOT_TOKEN: undefined, OPENAI_API_KEY: 'synthetic-fixture', WALDO_OWNER_TIMEZONE: 'UTC', WALDO_OWNER_TELEGRAM_ID: undefined } as never);
      const names = () => (owner as unknown as { forgetStores(): { name: string; run(t: readonly string[]): Promise<number> }[] }).forgetStores();
      expect(names().map(s => s.name)).not.toContain('told_today');
      toldToday(state.storage.sql).recordWaldo({ id: 'a', at: T, surface: 'app', kind: 'said', text: 'Call Priya Marsh' });
      ownerQuestions(state.storage.sql).ask({ id: 'q', at: T, question: 'Tell Priya Marsh?', waiter: { kind: 'run', runId: 'r' } });
      const stores = names();
      expect(stores.map(s => s.name)).toEqual(expect.arrayContaining(['told_today', 'owner_questions']));
      for (const store of stores.filter(s => s.name === 'told_today' || s.name === 'owner_questions')) await store.run(['Priya Marsh']);
      expect(JSON.stringify([...state.storage.sql.exec('SELECT * FROM told_today'), ...state.storage.sql.exec('SELECT * FROM owner_questions')])).not.toContain('Priya');
    });
  });
});

describe('the loop\'s choices reach the activity log', () => {
  it('silent, deferred and held runs are listed as chosen not to, with the reason; a spoken run is not', async () => {
    await inDo('output-loop-outcomes', async state => {
      const out = host(state);
      out.loopOutcome({ trace: 't1', job: 'j1', at: T, outcome: 'silent', reason: 'the owner is in a meeting and nothing is urgent' });
      out.loopOutcome({ trace: 't2', job: 'j2', at: T + 1, outcome: 'defer', reason: 'after the 3pm' });
      out.loopOutcome({ trace: 't3', job: 'j3', at: T + 2, outcome: 'held_quiet', reason: 'quiet hours' });
      out.loopOutcome({ trace: 't4', job: 'j4', at: T + 3, outcome: 'speak', reason: null });
      out.loopOutcome({ trace: 't5', job: 'j5', at: T + 4, outcome: 'held_consent', reason: 'follow-ups off' });
      out.loopOutcome({ trace: 't6', job: 'j6', at: T + 5, outcome: 'held_consent', reason: 'the owner turned the daily Brief off' });
      const page = await (await out.route(new Request(`https://owner${APP_ACTIVITY_PATH}`), APP_ACTIVITY_PATH))!.json() as { items: { kind: string; text: string; reason: string }[] };
      expect(page.items.map(i => [i.kind, i.text, i.reason])).toEqual([
        ['declined', 'Held a message', 'you turned the daily Brief off'],
        ['declined', 'Held a message', 'follow-ups are off'],
        ['declined', 'Held a message', 'your quiet hours'],
        ['declined', 'Kept something to tell you later', 'after the 3pm'],
        ['declined', 'Stayed quiet', 'the owner is in a meeting and nothing is urgent']]);
    });
  });
});

describe('an owner\'s edit to a card is feedback', () => {
  it('asking to change a card is told as the owner\'s edit', async () => {
    await inDo('output-card-edit', async state => {
      host(state).cardEdited('p0001', 'Move "Design review" to Thu 11:00');
      expect(toldToday(state.storage.sql).since(T)[0]).toMatchObject({ actor: 'owner', kind: 'edit', text: 'Asked to change the card: Move "Design review" to Thu 11:00' });
    });
  });
});
