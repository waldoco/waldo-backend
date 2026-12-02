import { WATCHING_MAX_DAYS_AHEAD_V1, WATCHING_MAX_ITEMS_V1, watchingChangeV1Schema, watchingCloseV1Schema, watchItemV1Schema, watchingMoveV1Schema,
  type WatchingChangeV1, type WatchItemV1 } from '../../../contracts/src/app/watching';
import type { Loop, LoopBook } from './loops';
import type { LoopJob, LoopJobs } from '../tasks/loop-jobs';
import { localIso, localToEpoch } from './reminders';

// "What I'm keeping an eye on" (contracts/src/app/watching.ts): Waldo's own open follow-ups and the check-backs its runs set,
// which the owner can see, close or move. Closing or moving one changes only when Waldo looks again, never what it does, so neither needs a card. A repeated
// request lands once by the loop's own state: a close of a closed one answers closed, a move to the same time answers it again.
export const APP_WATCHING_PATH = '/app/v1/watching';
export const APP_WATCHING_CLOSE_PATH = `${APP_WATCHING_PATH}/close`;
export const APP_WATCHING_MOVE_PATH = `${APP_WATCHING_PATH}/move`;

export type AppWatchingHost = Readonly<{
  loops: Pick<LoopBook, 'watching' | 'ownByRow' | 'close' | 'moveOwn'>;
  timers: Pick<LoopJobs, 'upcoming' | 'get' | 'move' | 'skip'>;
  timezone: string; now(): number;
  assertCurrent(): Promise<void>;
}>;
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
const NO_NOTE = 'Waldo set this to look again.';
const clip = (text: string, max: number) => [...text.trim()].slice(0, max).join('');
// A follow-up's due is the owner's wall clock; a day alone is looked at in the morning.
const instantOf = (due: string, timezone: string) => new Date(localToEpoch(due.length === 10 ? `${due}T09:00` : due, timezone)).toISOString();

const itemOf = (loop: Loop & { row: number }, timezone: string): WatchItemV1 | null => {
  const parsed = watchItemV1Schema.safeParse({ id: `loop:${loop.row}`, kind: 'loop', title: clip(loop.title, 120), why: clip(loop.note || NO_NOTE, 200),
    due_at: instantOf(loop.due!, timezone), source: 'planning', from_outside: loop.taint === 'external' });
  return parsed.success ? parsed.data : null;
};
// A check-back a run set itself: an end_run timer (follow_up:) or a run deferred to later (defer:). Matched on the id's start
// only, since a timer's id may hold another job's id. The rest of the loop book is Waldo's rhythm or plumbing: the day's
// baseline runs and beats, a burst of facts, a loop's due wake (listed as its loop) and a fenced reply's retry (fenced:).
const TIMER = 'timer:';
const ownTimer = (job: LoopJob) => job.status === 'armed' && job.due_at !== null && (job.id.startsWith('follow_up:') || job.id.startsWith('defer:'));
const TIMER_WHY = 'Waldo set this to look again.';
const timerItem = (job: LoopJob): WatchItemV1 | null => {
  const parsed = watchItemV1Schema.safeParse({ id: `${TIMER}${job.id}`, kind: 'timer', title: clip(job.note, 120), why: TIMER_WHY,
    due_at: new Date(job.due_at!).toISOString(), source: 'planning', from_outside: false });
  return parsed.success ? parsed.data : null;
};
// Enough of the book to fill the list after the rhythm and plumbing rows are left out.
const TIMER_SCAN = 500;

export async function appWatchingRequest(request: Request, host: AppWatchingHost): Promise<Response> {
  const url = new URL(request.url);
  await host.assertCurrent();
  if (url.pathname === APP_WATCHING_PATH) {
    if (request.method !== 'GET') return reply({ error: 'method_not_allowed' }, 405);
    if ([...url.searchParams.keys()].length) return reply({ error: 'invalid_query' }, 400);
    const loops = host.loops.watching(WATCHING_MAX_ITEMS_V1), armed = host.timers.upcoming(TIMER_SCAN), timers = armed.filter(ownTimer);
    const read = [...loops.flatMap(loop => itemOf(loop, host.timezone) ?? []), ...timers.flatMap(job => timerItem(job) ?? [])];
    if (read.length < loops.length + timers.length) console.error(JSON.stringify({ hop: 'app_watching', ok: false, code: 'item_unreadable', detail: String(loops.length + timers.length - read.length) }));
    // The app's list holds at most WATCHING_MAX_ITEMS_V1 (contracts/src/app/watching.ts); the soonest are kept.
    const items = read.sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at)).slice(0, WATCHING_MAX_ITEMS_V1); // fence: schema
    const next = armed.find(job => job.due_at !== null)?.due_at ?? null;
    return reply({ items, next_look_at: next === null ? null : new Date(next).toISOString() });
  }
  if (url.pathname !== APP_WATCHING_CLOSE_PATH && url.pathname !== APP_WATCHING_MOVE_PATH) return reply({ error: 'not_found' }, 404);
  if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);
  let raw: unknown; try { raw = await request.json(); } catch { return reply({ error: 'invalid_request' }, 400); }
  const closing = url.pathname === APP_WATCHING_CLOSE_PATH;
  const parsed = closing ? watchingCloseV1Schema.safeParse(raw) : watchingMoveV1Schema.safeParse(raw);
  if (!parsed.success) return reply({ error: 'invalid_request' }, 400);
  const { request_id, id } = parsed.data;
  const answer = (change: WatchingChangeV1) => reply(watchingChangeV1Schema.parse(change));
  const moved = watchingMoveV1Schema.safeParse(raw), at = moved.success ? Date.parse(moved.data.due_at) : NaN, now = host.now();
  const inReach = at > now && at - now <= WATCHING_MAX_DAYS_AHEAD_V1 * 86_400_000;
  if (id.startsWith(TIMER)) {
    // The owner moves or drops a check-back Waldo set; the run's wake follows the book's own move and skip.
    const job = host.timers.get(id.slice(TIMER.length));
    if (!job || !(job.id.startsWith('follow_up:') || job.id.startsWith('defer:'))) return reply({ error: 'not_found' }, 404);
    if (closing) {
      if (job.status === 'armed') await host.timers.skip(job.id, 'the owner closed it', 'owner');
      return answer({ request_id, id, state: 'closed' });
    }
    if (!inReach) return reply({ error: 'invalid_due' }, 400);
    if (job.status !== 'armed' || !await host.timers.move(job.id, at, 'owner')) return reply({ error: 'closed' }, 409);
    return answer({ request_id, id, state: 'moved', due_at: new Date(at).toISOString() });
  }
  const loop = host.loops.ownByRow(Number(id.slice('loop:'.length)));
  if (!loop) return reply({ error: 'not_found' }, 404);
  if (closing) {
    if (loop.status === 'open') host.loops.close(loop.id, 'dropped');
    return answer({ request_id, id, state: 'closed' });
  }
  if (!inReach) return reply({ error: 'invalid_due' }, 400);
  if (loop.status !== 'open') return reply({ error: 'closed' }, 409);
  const due = localIso(at, host.timezone).slice(0, 16);
  if (!host.loops.moveOwn(loop.id, due)) return reply({ error: 'closed' }, 409);
  return answer({ request_id, id, state: 'moved', due_at: instantOf(due, host.timezone) });
}
