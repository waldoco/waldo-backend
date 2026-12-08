import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { inboxDedupeKey } from '@waldo/contracts';
import { inboxStore } from '../src/inbox/store';
import { ownerOutput } from '../src/output/owner-output';
import { APP_KNOWS_EDIT_PATH, APP_KNOWS_PATH, APP_ONBOARDING_PROGRESS_PATH, APP_RUNNING_PATH, APP_RUNNING_STOP_PATH, APP_SKILLS_EDIT_PATH, APP_SKILLS_PATH } from '../src/output/screen-routes';
import { toldToday } from '../src/output/told-today';
import { ownerSkills } from '../src/skills/owner-skills';
import type { JobRow } from '../src/tasks/jobs';
import type { Claim } from '../src/memory/claims';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const RID = '6f1c8a4e-1b2d-4c3e-9f80-0a1b2c3d4e5f';
const job = (id: string, status: string, extra: Partial<JobRow> = {}) => ({ id, kind: 'task', origin: 'owner', status, created_at: T,
  brief_json: JSON.stringify({ title: `Task ${id}`, goal: 'g', context: '', done_when: '', effort: 'standard', started_at: T }), ...extra }) as unknown as JobRow;
const claim = (id: number, kind: string, source: string, extra: Partial<Claim> = {}) => ({ id, kind, text: `claim ${id}`, source, evidence: '', origin: null, status: 'active', created_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', seen_count: 1, ...extra }) as Claim;
const get = (path: string) => new Request(`https://owner${path}`);
const post = (path: string, body: unknown) => new Request(`https://owner${path}`, { method: 'POST', body: JSON.stringify(body) });

const setup = (state: DurableObjectState, overrides: { jobs?: JobRow[]; cancel?: (id: string) => boolean; claims?: Claim[]; schedulePush?: (at: number) => Promise<void> } = {}) => {
  const wakeLoop = vi.fn(), cancel = vi.fn(overrides.cancel ?? (() => true)), log = vi.fn();
  const out = ownerOutput({ ctx: state, now: () => T, wakeLoop, log, schedulePush: overrides.schedulePush ?? (async () => undefined), announce: async () => undefined,
    push: { accessToken: undefined, send: fetch, targets: async () => [], retire: async () => undefined, log: () => undefined },
    screens: { jobs: () => ({ open: () => overrides.jobs ?? [], cancel }), claims: () => overrides.claims ?? [], skills: () => ownerSkills(state.storage.sql, () => T),
      form: () => ({ timezone: 'UTC', busy: async () => null, readSeries: async () => ({ access: 'granted', read_at: '2026-11-29T09:00:00Z', sources: [] }) }),
      healthHistory: async () => null,
      onboarding: () => [{ source: 'mail', state: 'reading', events: 3, items: 120 }, { source: 'setup', state: 'done', events: 1, items: 1 }, { source: 'lookup', state: 'skipped', events: 0, items: 0 }] } });
  return { out, wakeLoop, cancel, log };
};
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(state));

describe('screen routes', () => {
  it('lists the owner\'s running tasks, not machine jobs or settled ones, and stops one', async () => {
    await inDo('screens-running', async state => {
      const { out, cancel } = setup(state, { jobs: [job('a', 'running'), job('b', 'awaiting_owner'), job('m', 'running', { origin: 'machine:x' }), job('c', 'applied')] });
      const page = await (await out.route(get(APP_RUNNING_PATH), APP_RUNNING_PATH))!.json() as { items: { id: string; state: string }[] };
      expect(page.items.map(i => [i.id, i.state])).toEqual([['a', 'running'], ['b', 'waiting_on_owner']]);
      expect(await (await out.route(post(APP_RUNNING_STOP_PATH, { id: 'a', request_id: RID }), APP_RUNNING_STOP_PATH))!.json()).toEqual({ state: 'stopping' });
      expect(cancel).toHaveBeenCalledWith('a', 'owner');
      expect(await (await out.route(post(APP_RUNNING_STOP_PATH, { id: 'm', request_id: RID }), APP_RUNNING_STOP_PATH))!.json()).toEqual({ state: 'not_found' });
    });
  });
  it('What Waldo knows reads the claims; an edit is told to the brain and wakes the loop, never written here', async () => {
    await inDo('screens-knows', async state => {
      const { out, wakeLoop } = setup(state, { claims: [claim(1, 'fact', 'stated'), claim(2, 'pattern', 'inferred', { evidence_refs: JSON.stringify([{ kind: 'mail', ref: 'msg:42', label: 'Thread with Dana' }]) } as never), claim(3, 'health', 'inferred', { retired_at: '2026-11-20' })] });
      const page = await (await out.route(get(APP_KNOWS_PATH), APP_KNOWS_PATH))!.json() as { entries: { id: string; kind: string; set_by: string; status: string }[] };
      expect(page.entries.map(e => [e.id, e.kind, e.set_by, e.status])).toEqual([['1', 'profile', 'owner', 'active'], ['2', 'constellation', 'waldo', 'active'], ['3', 'health', 'waldo', 'retired']]);
      // Confidence in words with its reason from the claim's own record; evidence carries source and label, never the internal ref.
      const full = page.entries as unknown as { confidence_level: string; confidence_reason: string; evidence: unknown[] }[];
      expect(full.map(e => e.confidence_level)).toEqual(['high', 'low', 'low']);
      expect(full[0]!.confidence_reason).toMatch(/owner/);
      expect(full[1]!.evidence).toEqual([{ source: 'mail', label: 'Thread with Dana' }]);
      expect(full.every(e => Array.isArray(e.evidence) && JSON.stringify(e.evidence).indexOf('"ref"') === -1)).toBe(true);
      const edit = await out.route(post(APP_KNOWS_EDIT_PATH, { action: 'correct', id: '2', claim: 'Only on weeknights.', request_id: RID }), APP_KNOWS_EDIT_PATH);
      expect(edit!.status).toBe(202);
      expect(toldToday(state.storage.sql).since(T)[0]).toMatchObject({ kind: 'edit', text: 'Correct what you know (spot 2) to: Only on weeknights.' });
      expect(wakeLoop).toHaveBeenCalledTimes(1);
    });
  });
  it('skills: the owner edits directly, accepts or rejects Waldo\'s proposal', async () => {
    await inDo('screens-skills', async state => {
      const { out } = setup(state), skills = ownerSkills(state.storage.sql, () => T);
      skills.write('brief', 'Morning Brief', 'v1', 'owner');
      skills.write('brief', 'Morning Brief', 'Waldo v2', 'waldo');
      const page = await (await out.route(get(APP_SKILLS_PATH), APP_SKILLS_PATH))!.json() as { skills: { name: string; proposed: { body: string } | null }[] };
      expect(page.skills[0]).toMatchObject({ name: 'brief', proposed: { body: 'Waldo v2' } });
      expect(await (await out.route(post(APP_SKILLS_EDIT_PATH, { action: 'accept_proposal', name: 'brief', request_id: RID }), APP_SKILLS_EDIT_PATH))!.json()).toEqual({ state: 'accepted' });
      expect(skills.load('brief')?.body).toBe('Waldo v2');
      expect(await (await out.route(post(APP_SKILLS_EDIT_PATH, { action: 'edit', name: 'brief', body: 'mine', request_id: RID }), APP_SKILLS_EDIT_PATH))!.json()).toEqual({ state: 'saved' });
      expect(skills.load('brief')?.body).toBe('mine');
    });
  });
  it('skills: the owner removes one Waldo wrote; it leaves the list and stays removed when Waldo writes it again', async () => {
    await inDo('screens-skills-remove', async state => {
      const { out } = setup(state), skills = ownerSkills(state.storage.sql, () => T);
      skills.write('trip-booking', 'How trips get booked', 'Aisle seat, no red-eyes.', 'waldo');
      const remove = async (name: string) => (await out.route(post(APP_SKILLS_EDIT_PATH, { action: 'remove', name, request_id: RID }), APP_SKILLS_EDIT_PATH))!.json();
      expect(await remove('trip-booking')).toEqual({ state: 'removed' });
      expect(await remove('never-written')).toEqual({ state: 'not_found' });
      const page = await (await out.route(get(APP_SKILLS_PATH), APP_SKILLS_PATH))!.json() as { skills: unknown[] };
      expect(page.skills).toEqual([]);
      expect(skills.load('trip-booking')).toBeNull();
      expect(skills.write('trip-booking', 'How trips get booked', 'Window seat now.', 'waldo')).toEqual({ ok: false, reason: 'removed_by_owner' });
      expect(skills.index()).toBe('- none yet');
      expect(skills.versions('trip-booking')).toHaveLength(1);
      expect(await (await out.route(post(APP_SKILLS_EDIT_PATH, { action: 'edit', name: 'trip-booking', body: 'Aisle, and lounge access.', request_id: RID }), APP_SKILLS_EDIT_PATH))!.json()).toEqual({ state: 'saved' });
      expect(skills.load('trip-booking')).toMatchObject({ body: 'Aisle, and lounge access.', set_by: 'owner', version: 2 });
    });
  });
  it('onboarding progress maps the inbox sources and leaves setup out', async () => {
    await inDo('screens-onboarding', async state => {
      const { out } = setup(state);
      expect(await (await out.route(get(APP_ONBOARDING_PROGRESS_PATH), APP_ONBOARDING_PROGRESS_PATH))!.json()).toEqual({ sources: [
        { source: 'mail', state: 'reading', read: 120, total: null }, { source: 'look_up', state: 'skipped', read: 0, total: null }] });
    });
  });
});

describe('reaction facts and the scheduled push', () => {
  it('a reaction fact appended to the inbox becomes feedback on the message it names, once', async () => {
    await inDo('screens-reaction-fact', async state => {
      const { out, log } = setup(state);
      toldToday(state.storage.sql).recordWaldo({ id: 'outbox:1', at: T, surface: 'whatsapp', kind: 'said', text: 'Brief', providerIds: ['wamid.1'] });
      const inbox = out.observed(inboxStore(state.storage.sql, () => T));
      const fact = { dedupe_key: inboxDedupeKey.reaction('whatsapp', 'r1'), occurred_at: T + 1, body: { kind: 'reaction' as const, surface: 'whatsapp' as const, target_id: 'wamid.1', emoji: '👍' } };
      inbox.append(fact); inbox.append(fact);
      const rows = toldToday(state.storage.sql).since(T).filter(r => r.kind === 'reaction');
      expect(rows.map(r => [r.text, r.refersTo])).toEqual([['👍', 'outbox:1']]);
      // Each append is an ingress span on the turn log, the redelivery marked a duplicate; the emoji is not in it.
      expect(log.mock.calls.map(([entry]) => [entry.hop, entry.fact_kind, entry.duplicate])).toEqual([['ingress', 'reaction', false], ['ingress', 'reaction', true]]);
      expect(JSON.stringify(log.mock.calls)).not.toContain('👍');
    });
  });
  it('a coalesced push puts one schedule row at its due time', async () => {
    await inDo('screens-push', async state => {
      const schedulePush = vi.fn(async () => undefined), { out } = setup(state, { schedulePush });
      expect(await out.requestSync(['chat'])).toBe('none');
      expect(await out.requestSync(['form'])).toBe('coalesced');
      const { SILENT_PUSH_MIN_INTERVAL_MS } = await import('../src/output/live-sync');
      expect(schedulePush).toHaveBeenCalledWith(T + SILENT_PUSH_MIN_INTERVAL_MS);
    });
  });
});

describe('the loop\'s phone-sync port', () => {
  it('asks the open app through the socket, refuses an empty ask, and is rate-limited', async () => {
    const { loopPhoneSync } = await import('../src/output/owner-output');
    const { PHONE_SYNC_PER_HOUR } = await import('../src/output/live-sync');
    let seq = 0;
    const sendSync = vi.fn(async () => ({ route: 'socket' as const, seq: seq += 1 }));
    const store = new Map<string, unknown>(), kv = { get: <V,>(k: string) => store.get(k) as V | undefined, put: (k: string, v: unknown) => { store.set(k, v); }, delete: (k: string) => store.delete(k) };
    const port = loopPhoneSync({ sendSync }, kv, () => T);
    expect(await port.request({ kinds: [], reason: 'x', runId: 'r' })).toEqual({ sent: false });
    for (let i = 0; i < PHONE_SYNC_PER_HOUR; i += 1) expect(await port.request({ kinds: ['health', 'health', 'screen_time'], reason: 'stale', runId: 'r' })).toEqual({ sent: true });
    expect(await port.request({ kinds: ['health'], reason: 'stale', runId: 'r' })).toEqual({ sent: false });
    expect(sendSync).toHaveBeenLastCalledWith(['health_ingest', 'screen_time']);
  });
});

describe('the owner\'s pause', () => {
  it('holds Waldo-first sends until it ends (at most a week), answers still go, and the owner can resume', async () => {
    const { breakerOrPause, ownerPause, PAUSE_MAX_MS } = await import('../src/output/pause');
    const { APP_PAUSE_PATH } = await import('../src/output/screen-routes');
    await inDo('screens-pause', async state => {
      const { out } = setup(state);
      const set = async (until: number | null) => (await out.route(post(APP_PAUSE_PATH, { until, request_id: RID }), APP_PAUSE_PATH))!.json();
      expect(await set(T + 3_600_000)).toEqual({ paused_until: T + 3_600_000 });
      expect(await set(T + 30 * 86_400_000)).toEqual({ paused_until: T + PAUSE_MAX_MS });
      const fence = breakerOrPause({ tripped: () => null }, ownerPause(state.storage.kv));
      expect(fence.tripped(T)).toEqual({ until: T + PAUSE_MAX_MS });
      expect(breakerOrPause({ tripped: () => ({ until: T + 2 * PAUSE_MAX_MS }) }, ownerPause(state.storage.kv)).tripped(T)).toEqual({ until: T + 2 * PAUSE_MAX_MS });
      expect(await set(null)).toEqual({ paused_until: null });
      expect(fence.tripped(T)).toBeNull();
      expect(await (await out.route(get(APP_PAUSE_PATH), APP_PAUSE_PATH))!.json()).toEqual({ paused_until: null });
    });
  });
});

describe('health first in onboarding (C12)', () => {
  it('orders health history, then intake, then the rest; per-kind counts and long_history come from the health plane', async () => {
    const { onboardingPage } = await import('../src/output/screen-routes');
    const rows = [{ source: 'mail', state: 'reading' as const, events: 1, items: 10 }, { source: 'intake', state: 'pending' as const, events: 0, items: 0 },
      { source: 'health', state: 'reading' as const, events: 3, items: 900 }];
    const history = { horizon: '2026-09-01', long_history: false, kinds: [
      { source: 'apple', kind: 'sleep_duration', cursor: 'c1', chunks: 3, samples: 300 }, { source: 'health_connect', kind: 'sleep_duration', cursor: 'c2', chunks: 1, samples: 20 },
      { source: 'apple', kind: 'resting_heart_rate', cursor: 'c3', chunks: 0, samples: 0 }] };
    const page = onboardingPage(rows, history);
    expect(page.sources.map(s => s.source)).toEqual(['health_history', 'intake', 'mail']);
    expect(page.sources[0]).toMatchObject({ long_history: false, kinds: [{ kind: 'sleep_duration', read: 320, state: 'reading' }, { kind: 'resting_heart_rate', read: 0, state: 'pending' }] });
    expect(onboardingPage(rows, null).sources[0]).not.toHaveProperty('kinds');
    expect(onboardingPage(rows, { nonsense: true }).sources[0]).not.toHaveProperty('long_history');
  });
});
