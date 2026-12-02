import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { watchingChangeV1Schema, watchingListV1Schema } from '../../contracts/src/app/watching';
import { APP_WATCHING_CLOSE_PATH, APP_WATCHING_MOVE_PATH, APP_WATCHING_PATH, appWatchingRequest } from '../src/channels/app-watching';
import { loopBook } from '../src/channels/loops';
import { loopJobs } from '../src/tasks/loop-jobs';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { ensureSchema } from '../src/tracer/schema';

// "What I'm keeping an eye on": Waldo's own follow-ups and the check-backs its runs set, listed for the app, closed or moved by
// the owner. Every title is synthetic.
const NOW = Date.parse('2030-03-04T03:30:00Z');
const ZONE = 'Asia/Kolkata';
let seq = 0;
const withLoops = (work: (h: Readonly<{ loops: ReturnType<typeof loopBook>; timers: ReturnType<typeof loopJobs>; due(id: string): number | null; changes(): number; call(path: string, body?: unknown, method?: string): Promise<{ status: number; body: any }> }>) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`app-watching-${seq += 1}`)), async (_instance, state) => {
    let n = 0, changed = 0;
    ensureSchema(state.storage);
    const loops = loopBook(state.storage.sql, { newId: () => `id${n += 1}`, now: () => NOW, changed: () => { changed += 1; } });
    const timers = loopJobs(state.storage.sql, new Scheduler(state.storage.sql, state.storage, { ...productionDeps(), now: () => NOW }), () => NOW);
    // When the run's wake is placed, as the scheduler holds it: what a move and a close change.
    const due = (id: string) => state.storage.sql.exec<{ due_at: number }>('SELECT due_at FROM schedule WHERE id = ?', id).toArray()[0]?.due_at ?? null;
    const call = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
      const response = await appWatchingRequest(new Request(`https://owner${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
        { loops, timers, timezone: ZONE, now: () => NOW, assertCurrent: async () => undefined });
      return { status: response.status, body: await response.json() };
    };
    try { await work({ loops, timers, due, call, changes: () => changed }); } finally { await state.storage.deleteAlarm(); }
  });
const own = (loops: ReturnType<typeof loopBook>, title: string, due: string, extra: Record<string, unknown> = {}, taint: 'external' | null = null) =>
  loops.open({ title, due, ...extra } as never, { origin: 'waldo', taint, chainDepth: 1 });

describe('the watching list', () => {
  it('golden: Waldo\'s own open follow-ups in due order, each with its why and its instant, and nothing of the owner\'s', async () => withLoops(async ({ loops, call }) => {
    own(loops, 'Check the evening gym block', '2030-03-04T19:20', { note: 'Did the 18:00 block happen?' });
    own(loops, 'Look at the quote reply', '2030-03-04T12:00', {}, 'external');
    loops.open({ title: 'Send the deck', due: '2030-03-04T10:00' });
    const { status, body } = await call(APP_WATCHING_PATH);
    expect(status).toBe(200);
    expect(watchingListV1Schema.parse(body).items).toEqual([
      { id: 'loop:2', kind: 'loop', title: 'Look at the quote reply', why: 'Waldo set this to look again.', due_at: '2030-03-04T06:30:00.000Z', source: 'planning', from_outside: true },
      { id: 'loop:1', kind: 'loop', title: 'Check the evening gym block', why: 'Did the 18:00 block happen?', due_at: '2030-03-04T13:50:00.000Z', source: 'planning', from_outside: false },
    ]);
  }));

  it('an empty list, a query and a wrong method', async () => withLoops(async ({ call }) => {
    expect(await call(APP_WATCHING_PATH)).toEqual({ status: 200, body: { items: [], next_look_at: null } });
    expect((await call(`${APP_WATCHING_PATH}?all=1`)).status).toBe(400);
    expect((await call(APP_WATCHING_PATH, {}, 'POST')).status).toBe(405);
  }));
});

describe('closing and moving one', () => {
  it('golden: "don\'t bother" closes it, and the same request again answers closed without changing anything', async () => withLoops(async ({ loops, call }) => {
    const loop = own(loops, 'Check the evening gym block', '2030-03-04T19:20');
    const first = await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_fixture_1', id: 'loop:1' });
    expect(first).toEqual({ status: 200, body: { request_id: 'req_fixture_1', id: 'loop:1', state: 'closed' } });
    expect(loops.get(loop.id)!.status).toBe('dropped');
    expect(await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_fixture_1', id: 'loop:1' })).toEqual(first);
    expect((await call(APP_WATCHING_PATH)).body.items).toEqual([]);
  }));

  it('golden: a move lands on the owner\'s minute, tells the book\'s listener so the loop\'s wake follows, and answers the instant it took', async () => withLoops(async ({ loops, call, changes }) => {
    const loop = own(loops, 'Check the evening gym block', '2030-03-04T19:20');
    const before = changes();
    const moved = await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_fixture_2', id: 'loop:1', due_at: '2030-03-05T02:30:20.000Z' });
    expect(moved.status).toBe(200);
    expect(watchingChangeV1Schema.parse(moved.body)).toEqual({ request_id: 'req_fixture_2', id: 'loop:1', state: 'moved', due_at: '2030-03-05T02:30:00.000Z' });
    expect(loops.get(loop.id)!.due).toBe('2030-03-05T08:00');
    expect(changes()).toBe(before + 1);
  }));

  it('refuses a move to the past or past two weeks, a closed one, an owner\'s loop and a malformed request', async () => withLoops(async ({ loops, call }) => {
    own(loops, 'Check the evening gym block', '2030-03-04T19:20');
    loops.open({ title: 'Send the deck', due: '2030-03-04T10:00' });
    expect((await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_fixture_3', id: 'loop:1', due_at: '2030-03-04T03:00:00Z' })).body).toEqual({ error: 'invalid_due' });
    expect((await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_fixture_3', id: 'loop:1', due_at: '2030-03-19T04:00:00Z' })).body).toEqual({ error: 'invalid_due' });
    expect((await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_fixture_4', id: 'loop:2' })).status).toBe(404);
    expect((await call(APP_WATCHING_CLOSE_PATH, { request_id: 'short', id: 'loop:1' })).status).toBe(400);
    await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_fixture_5', id: 'loop:1' });
    expect(await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_fixture_6', id: 'loop:1', due_at: '2030-03-05T02:30:00Z' })).toEqual({ status: 409, body: { error: 'closed' } });
  }));
});

const AT = (iso: string) => Date.parse(iso);
describe('the check-backs Waldo\'s runs set', () => {
  it('golden: listed beside the loops in due order; the day\'s rhythm, a burst of facts and plumbing are not items, and the next look is the earliest of all', async () => withLoops(async ({ loops, timers, call }) => {
    own(loops, 'Check the evening gym block', '2030-03-04T19:20');
    await timers.arm({ id: 'follow_up:facts:1:0', kind: 'follow_up', due_at: AT('2030-03-04T11:00:00Z'), note: 'Has the signed lease come back?', set_by: 'model' });
    await timers.arm({ id: 'defer:baseline:brief:2030-03-04', kind: 'defer', due_at: AT('2030-03-04T05:00:00Z'), note: 'Raise the Friday clash after the standup.', set_by: 'model' });
    await timers.arm({ id: 'baseline:close:2030-03-04', kind: 'baseline', due_at: AT('2030-03-04T04:00:00Z'), note: 'Baseline Close', set_by: 'baseline' });
    await timers.arm({ id: 'beat:2030-03-04T04:30', kind: 'baseline', due_at: AT('2030-03-04T04:30:00Z'), note: 'A beat', set_by: 'baseline' });
    await timers.arm({ id: 'fenced:follow_up:x:0', kind: 'follow_up', due_at: AT('2030-03-04T04:45:00Z'), note: 'Your message was not sent.', set_by: 'model' });
    await timers.arm({ id: 'loop_due:id1@2030-03-04T19:20', kind: 'follow_up', due_at: AT('2030-03-04T13:50:00Z'), note: 'loop due', set_by: 'baseline' });
    const body = watchingListV1Schema.parse((await call(APP_WATCHING_PATH)).body);
    expect(body.items.map(item => [item.id, item.kind, item.due_at])).toEqual([
      ['timer:defer:baseline:brief:2030-03-04', 'timer', '2030-03-04T05:00:00.000Z'],
      ['timer:follow_up:facts:1:0', 'timer', '2030-03-04T11:00:00.000Z'],
      ['loop:1', 'loop', '2030-03-04T13:50:00.000Z'],
    ]);
    expect(body.items[1]).toMatchObject({ title: 'Has the signed lease come back?', why: 'Waldo set this to look again.', source: 'planning', from_outside: false });
    expect(body.next_look_at).toBe('2030-03-04T04:00:00.000Z');
  }));

  it('golden: a move re-places the run\'s wake at the instant asked; a close cancels it and is answered again the same', async () => withLoops(async ({ timers, due, call }) => {
    const id = 'follow_up:facts:1:0';
    await timers.arm({ id, kind: 'follow_up', due_at: AT('2030-03-04T11:00:00Z'), note: 'Has the signed lease come back?', set_by: 'model' });
    const moved = await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_timer_01', id: `timer:${id}`, due_at: '2030-03-05T02:30:00.000Z' });
    expect(watchingChangeV1Schema.parse(moved.body)).toEqual({ request_id: 'req_timer_01', id: `timer:${id}`, state: 'moved', due_at: '2030-03-05T02:30:00.000Z' });
    expect(due(id)).toBe(AT('2030-03-05T02:30:00Z'));
    expect(timers.get(id)).toMatchObject({ status: 'armed', set_by: 'owner' });
    const closed = await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_timer_02', id: `timer:${id}` });
    expect(closed).toEqual({ status: 200, body: { request_id: 'req_timer_02', id: `timer:${id}`, state: 'closed' } });
    expect(timers.get(id)).toMatchObject({ status: 'skipped', set_by: 'owner' });
    expect(due(id)).toBeNull();
    expect(await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_timer_02', id: `timer:${id}` })).toEqual(closed);
    expect((await call(APP_WATCHING_PATH)).body.items).toEqual([]);
    // A closed check-back is not brought back by a move.
    expect(await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_timer_03', id: `timer:${id}`, due_at: '2030-03-05T02:30:00.000Z' })).toEqual({ status: 409, body: { error: 'closed' } });
    expect(timers.get(id)!.status).toBe('skipped');
  }));

  it('refuses the rhythm, an unknown timer and a move out of reach', async () => withLoops(async ({ timers, call }) => {
    await timers.arm({ id: 'baseline:close:2030-03-04', kind: 'baseline', due_at: AT('2030-03-04T15:30:00Z'), note: 'Baseline Close', set_by: 'baseline' });
    await timers.arm({ id: 'follow_up:facts:1:0', kind: 'follow_up', due_at: AT('2030-03-04T11:00:00Z'), note: 'Look again', set_by: 'model' });
    expect((await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_timer_04', id: 'timer:baseline:close:2030-03-04' })).status).toBe(404);
    expect(timers.get('baseline:close:2030-03-04')!.status).toBe('armed');
    expect((await call(APP_WATCHING_CLOSE_PATH, { request_id: 'req_timer_05', id: 'timer:follow_up:nothing:0' })).status).toBe(404);
    expect((await call(APP_WATCHING_MOVE_PATH, { request_id: 'req_timer_06', id: 'timer:follow_up:facts:1:0', due_at: '2030-03-19T04:00:00Z' })).body).toEqual({ error: 'invalid_due' });
  }));
});
