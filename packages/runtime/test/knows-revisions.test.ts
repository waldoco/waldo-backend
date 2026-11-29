import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { appKnowsHistoryV1Schema } from '../../contracts/src/app/screens';
import { claimStore } from '../src/memory/claims';
import { applyOwnerKnowsEdit } from '../src/memory/owner-edits';
import { revisionsOf } from '../src/memory/revisions';
import { ownerOutput } from '../src/output/owner-output';
import { APP_KNOWS_HISTORY_PATH, APP_KNOWS_PATH } from '../src/output/screen-routes';
import { ownerSkills } from '../src/skills/owner-skills';

const AT = '2026-11-29T09:00:00.000Z', LATER = '2026-11-30T09:00:00.000Z', LATEST = '2026-12-01T09:00:00.000Z';
const REQ = '3d0c2a1b-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
let sequence = 0;
const withClaims = (work: (claims: ReturnType<typeof claimStore>, state: DurableObjectState) => Promise<void> | void) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`knows-revisions-${sequence++}`)), async (_i, state) =>
    work(claimStore(state.storage.sql, job => state.storage.transactionSync(job)), state));

// Waldo's read, then the owner's correction, then Waldo's own re-read of an entry it still holds.
const threeVersions = (claims: ReturnType<typeof claimStore>) => {
  claims.add({ kind: 'routine', text: 'Runs in the mornings', source: 'inferred', evidence: 'calendar' }, AT);
  const first = claims.claims()[0]!;
  expect(claims.correct(first.id, { kind: 'routine', text: 'Runs in the evenings', source: 'inferred', evidence: 'calendar again' }, LATER)).toBe(true);
  const second = claims.claims()[0]!;
  expect(applyOwnerKnowsEdit(claims, { action: 'correct', id: String(second.id), claim: 'Runs at lunch', request_id: REQ }, LATEST)).toBe('applied');
  return { first, second, third: claims.claims()[0]! };
};

describe('an entry\'s revision history', () => {
  it('reads every version oldest first, who set each and which is current', () => withClaims(claims => {
    const { first, second, third } = threeVersions(claims);
    expect(revisionsOf(claims, third.id)).toEqual([
      { revision: 0, id: first.id, text: 'Runs in the mornings', set_by: 'waldo', at: AT, current: false },
      { revision: 1, id: second.id, text: 'Runs in the evenings', set_by: 'waldo', at: LATER, current: false },
      { revision: 2, id: third.id, text: 'Runs at lunch', set_by: 'owner', at: LATEST, current: true },
    ]);
    expect(revisionsOf(claims, 99_999)).toBeNull();
  }));

  it('undoing a revision puts the earlier words back as a new owner revision, and rewrites no history', () => withClaims(claims => {
    const { third } = threeVersions(claims);
    const before = claims.versions(third.id).map(row => [row.id, row.text, row.status]);
    expect(applyOwnerKnowsEdit(claims, { action: 'undo_revision', id: String(third.id), revision: 2, request_id: REQ }, LATEST)).toBe('applied');
    const now = claims.claims()[0]!;
    expect(now).toMatchObject({ text: 'Runs in the evenings', origin: 'owner', source: 'stated', supersedes_id: third.id });
    const history = revisionsOf(claims, now.id)!;
    expect(history.map(row => [row.revision, row.text, row.set_by, row.current])).toEqual([
      [0, 'Runs in the mornings', 'waldo', false], [1, 'Runs in the evenings', 'waldo', false], [2, 'Runs at lunch', 'owner', false], [3, 'Runs in the evenings', 'owner', true]]);
    expect(claims.versions(now.id).slice(0, 3).map(row => [row.id, row.text])).toEqual(before.map(([id, text]) => [id, text]));
    // Undo of a revision that does not exist, of a superseded row, or that would change nothing.
    expect(applyOwnerKnowsEdit(claims, { action: 'undo_revision', id: String(now.id), revision: 9, request_id: REQ }, LATEST)).toBe('not_found');
    expect(applyOwnerKnowsEdit(claims, { action: 'undo_revision', id: String(third.id), revision: 1, request_id: REQ }, LATEST)).toBe('not_found');
    expect(applyOwnerKnowsEdit(claims, { action: 'undo_revision', id: String(now.id), revision: 2, request_id: REQ }, LATEST)).toBe('applied');
    expect(claims.claims()[0]!.id).toBe(now.id);
  }));

  it('the owner\'s restore wins: Waldo cannot replace it with its own read', () => withClaims(claims => {
    const { third } = threeVersions(claims);
    applyOwnerKnowsEdit(claims, { action: 'undo_revision', id: String(third.id), revision: 1, request_id: REQ }, LATEST);
    const restored = claims.claims()[0]!;
    expect(restored).toMatchObject({ text: 'Runs in the mornings', origin: 'owner' });
    expect(claims.correct(restored.id, { kind: 'routine', text: 'Runs at night', source: 'inferred', evidence: 'calendar' }, LATEST)).toBe(false);
    expect(claims.claims()[0]!.text).toBe('Runs in the mornings');
  }));

  it('forgetting the entry erases the whole chain, so no history is left to read', () => withClaims(claims => {
    const { first, third } = threeVersions(claims);
    expect(claims.purge([third.id], LATEST).ready).toBe(true);
    const purging = claims.claims('purging').map(claim => claim.id);
    expect(purging.sort()).toEqual(claims.versions(third.id).map(row => row.id).sort());
    claims.settle(purging);
    expect(claims.versions(first.id)).toEqual([]);
    expect(revisionsOf(claims, third.id)).toBeNull();
  }));
});

describe('the app\'s history route', () => {
  it('serves a listed entry\'s history and the revision count on the knows page; anything else is not found', () => withClaims((claims, state) => {
    const { third } = threeVersions(claims);
    claims.add({ kind: 'fact', text: 'Lives in Pune', source: 'stated', evidence: 'owner said so', origin: 'owner' }, AT);
    const out = ownerOutput({ ctx: state, now: () => Date.parse(LATEST), wakeLoop: () => undefined, schedulePush: async () => undefined, announce: async () => undefined,
      push: { accessToken: undefined, send: fetch, today: () => '2026-12-01', targets: async () => [], retire: async () => undefined, log: () => undefined },
      screens: { jobs: () => ({ open: () => [], cancel: () => false }), claims: () => claims.claims(), revisions: id => revisionsOf(claims, id), skills: () => ownerSkills(state.storage.sql, Date.now),
        form: () => ({ timezone: 'UTC', busy: async () => null, readSeries: async () => ({ access: 'granted', read_at: LATEST, sources: [] }) }), healthHistory: async () => null, onboarding: () => [] } });
    const get = (path: string) => new Request(`https://owner${path}`);
    return (async () => {
      const page = await (await out.route(get(APP_KNOWS_PATH), APP_KNOWS_PATH))!.json() as { entries: { claim: string; revisions: number | null }[] };
      expect(Object.fromEntries(page.entries.map(entry => [entry.claim, entry.revisions]))).toEqual({ 'Runs at lunch': 3, 'Lives in Pune': 1 });
      const history = await out.route(get(`${APP_KNOWS_HISTORY_PATH}?id=${third.id}`), APP_KNOWS_HISTORY_PATH);
      expect(history!.status).toBe(200);
      const body = appKnowsHistoryV1Schema.parse(await history!.json());
      expect(body.revisions.map(row => [row.revision, row.claim, row.set_by, row.current])).toEqual([[0, 'Runs in the mornings', 'waldo', false], [1, 'Runs in the evenings', 'waldo', false], [2, 'Runs at lunch', 'owner', true]]);
      expect(body.revisions[2]!.at).toBe(Date.parse(LATEST));
      for (const id of [String(third.supersedes_id), '99999', 'abc', '']) expect((await out.route(get(`${APP_KNOWS_HISTORY_PATH}?id=${id}`), APP_KNOWS_HISTORY_PATH))!.status).toBe(404);
    })();
  }));
});
