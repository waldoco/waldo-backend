import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, type TaskResult } from '@waldo/contracts';
import { claimStore, JOIN_SPOTS_MAX, promotionInput } from '../src/memory/claims';
import { constellationJoinApplier, JOIN_PROPOSAL, joinLifeModelHandler, startConstellationJoin } from '../src/memory/constellation-join';
import { numericHealthIn, sanitise } from '../src/scribe/sanitiser';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { jobBook } from '../src/tasks/jobs';

// The life model holds the owner's health in numbers when the model judges them useful, and the model starts the join itself
// whenever it sees a pattern has formed, not only at night. Every value is synthetic.
const NOW = Date.parse('2026-12-01T13:00:00Z');
let sequence = 0;
const inDo = (work: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`life-model-health-join-${sequence++}`)), async (_i, state) => work(state));
const done = (proposals: unknown[]): TaskResult => ({ status: 'done', summary: 'Joined.', findings: [], proposals, left: [] }) as unknown as TaskResult;
const io = { trace: 't', current: async () => undefined, settle: () => undefined };
const ctx = { authenticatedUserId: 'user-1', trigger: 'user_message', hasApproval: () => true, sourceTaint: null, toolArgSourceTaint: null, sanitise,
  session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: NOW }) } as ToolDispatcherContext;

const setup = (state: DurableObjectState) => {
  const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
  let n = 0;
  const book = jobBook(state.storage.sql, { now: () => NOW, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
  const applier = constellationJoinApplier({ visible: () => claims, now: () => NOW, transaction: work => state.storage.transactionSync(work), joined: () => undefined, log: () => undefined });
  // A week of mornings after a late call, each a spot Waldo read from the health plane.
  const week = Array.from({ length: 7 }, (_, day) => {
    const text = `HRV dipped to ${36 + day} ms the morning after a late call`;
    claims.add({ kind: 'health', text, source: 'inferred', evidence: 'health plane', origin: 'agent', source_ref: `health:hrv:2026-11-${String(23 + day).padStart(2, '0')}`, area: 'body' }, new Date(NOW - (7 - day) * 86_400_000).toISOString());
    return claims.claims().find(claim => claim.text === text)!.id;
  });
  return { claims, book, applier, week };
};

describe('a week of HRV dips joins into a constellation that carries the number, started by the model mid-day', () => {
  it('the model starts the join from a turn, the worker sees the readings, and the label keeps the number', async () => {
    await inDo(async state => {
      const { claims, book, applier, week } = setup(state);
      for (const id of week) expect(promotionInput(claims)).toContain(`<spot id="${id}"`);
      expect(promotionInput(claims)).toContain('HRV dipped to 36 ms');
      const handler = joinLifeModelHandler(() => startConstellationJoin({ book, now: NOW, surface: 'app', held: [], visible: claims, last: null }));
      const started = await dispatchTool({ id: 'c1', name: 'join_life_model', args: { reason: 'a week of HRV dips after late calls' } }, ctx, { handlers: [handler as never] });
      expect(started).toMatchObject({ ok: true, data: { started: true } });
      const job = (started as { data: { job_id: string } }).data.job_id;
      expect(book.get(job)?.origin).toMatch(/constellation_join$/);

      const label = 'HRV 38 ms after late calls';
      const plan = { tool: JOIN_PROPOSAL, args: { constellations: [{ id: null, replaces: [], area: 'body', label, summary: 'Your HRV dipped to 38 ms the morning after each late call.', strength: 0.8, spots: week }], links: [], promoted: [] } };
      await applier.apply(null as never, done([plan]), io);
      expect(claims.nodes()).toMatchObject([{ label, domain: 'body', status: 'active' }]);
      expect(numericHealthIn(label)).toBe(true);

      // The owner takes it away: the same spots never build it again, under its words or new ones.
      claims.forgetNode(claims.nodes()[0]!.id, new Date(NOW).toISOString());
      await applier.apply(null as never, done([{ ...plan, args: { ...plan.args, constellations: [{ ...plan.args.constellations[0]!, label: 'HRV low after late calls' }] } }]), io);
      expect(claims.nodes().filter(node => node.status === 'active')).toEqual([]);
    });
  });

  it('Waldo revises its own health spots: two readings merge into one note that keeps the numbers', async () => {
    await inDo(async state => {
      const { claims, week } = setup(state);
      const merged = claims.combine([week[0]!, week[1]!], { kind: 'health', text: 'HRV dipped to 36-37 ms on two mornings after late calls' }, new Date(NOW).toISOString());
      expect(merged).not.toBeNull();
      expect(claims.claims().find(claim => claim.id === merged)?.text).toBe('HRV dipped to 36-37 ms on two mornings after late calls');
    });
  });
});

describe('a join over more spots than one brief lists', () => {
  it('lists the newest page and says how many older spots exist, by area and id range, and how to read them', async () => {
    await inDo(async state => {
      const claims = claimStore(state.storage.sql, work => state.storage.transactionSync(work));
      for (let i = 0; i < JOIN_SPOTS_MAX + 6; i++) claims.add({ kind: 'fact', text: `The owner mentioned synthetic errand number ${i} in passing.`, source: 'stated', evidence: `errand ${i}`, origin: 'owner', area: i < 4 ? 'home' : 'work' }, new Date(NOW - (500 - i) * 60_000).toISOString());
      const ids = claims.claims().map(claim => claim.id).sort((a, b) => a - b);
      const input = promotionInput(claims);
      expect(input.match(/<spot id=/g)).toHaveLength(JOIN_SPOTS_MAX);
      expect(input).toContain(`<spot id="${ids.at(-1)}"`);
      expect(input).not.toContain(`<spot id="${ids[0]}"`);
      expect(input).toContain(`<older_spots count="6" ids="${ids[0]}-${ids[5]}" areas="home:4,work:2">`);
      expect(input).toContain('read_memory');
    });
  });
});
