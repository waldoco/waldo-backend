// A forget that has not finished withholds only what carries its topic: the promotion model never reads the held topic, and
// a pending topic whose stores now verify clean is settled by the purge job, with unrelated words surviving. The nightly
// memory pass that withholds held turns is a worker's job now (memory-pass-worker.test.ts). Synthetic topics only.
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { episodeIndex, OWNER_SAID } from '../src/channels/episodes';
import { redactConversationEntries } from '../src/channels/conversation-store';
import { claimStore, FORGOTTEN, withOutsideNotes } from '../src/memory/claims';
import { forgetPurge, type ForgetStore } from '../src/memory/forget-purge';
import { holdTopic } from './helpers/pending-topic';

const UNRELATED = 'The team holds steady instead of rushing';
const openai = vi.hoisted(() => ({ inputs: [] as string[], promotion: '{"constellations":[],"links":[],"promoted":[]}' }));
vi.mock('openai', () => ({ default: class { responses = { create: async (body: unknown) => {
  const input = JSON.stringify(body);
  openai.inputs.push(input);
  const output_text = input.includes('"name":"promotion"') ? openai.promotion : 'Done';
  return { id: 'fixture', output_text, output: [], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } };
} }; } }));
const { createOwnerResponder } = await import('../src/channels/owner-turn');
beforeEach(() => { openai.inputs = []; openai.promotion = '{"constellations":[],"links":[],"promoted":[]}'; });

describe('the owner turn with a forget still pending', () => {
  it('promotion never reads a claim or node that carries the held topic', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('promote-held-topic')), async (_i, state) => {
      const memory = claimStore(state.storage.sql);
      memory.add({ kind: 'observation', text: 'Has green tea after lunch', source: 'stated', evidence: 'green tea after lunch', origin: 'owner', source_ref: 'owner, app-1' }, '2026-10-19T08:00:00Z');
      memory.add({ kind: 'observation', text: 'The team holds steady', source: 'stated', evidence: 'The team holds steady', origin: 'owner', source_ref: 'owner, app-2' }, '2026-10-20T08:00:00Z');
      memory.saveNode({ id: null, domain: 'food', label: 'Afternoon tea', summary: 'Tea after lunch', strength: 0.5, status: 'active', supporting_spots: [1] }, '2026-10-20T08:00:00Z');
      holdTopic(state.storage.sql, 'tea', '2026-10-18T08:00:00Z');
      await createOwnerResponder('fixture', undefined, memory).promote('promote-1');
      const promotion = openai.inputs.find(input => input.includes('"name":"promotion"'))!;
      expect(promotion).toContain('The team holds steady');
      expect(promotion).not.toMatch(/\btea\b/i);
    });
  });
  it('the join is told the same rule on every store, outside notes and all', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('promote-rule-told')), async (_i, state) => {
      const memory = claimStore(state.storage.sql);
      memory.add({ kind: 'observation', text: 'The team holds steady', source: 'stated', evidence: 'The team holds steady', origin: 'owner', source_ref: 'owner, app-2' }, '2026-10-20T08:00:00Z');
      const outsideRule = 'Spots marked origin=\\"outside\\" come from mail, calendar or the web';
      await createOwnerResponder('fixture', undefined, memory).promote('promote-plain');
      expect(openai.inputs.find(input => input.includes('"name":"promotion"'))).toContain(outsideRule);
      openai.inputs = [];
      await createOwnerResponder('fixture', undefined, withOutsideNotes(memory)).promote('promote-outside');
      expect(openai.inputs.find(input => input.includes('"name":"promotion"'))).toContain(outsideRule);
    });
  });
  it('promotion cannot build a node on held claims even when it names them', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('promote-held-cited')), async (_i, state) => {
      const memory = claimStore(state.storage.sql);
      memory.add({ kind: 'observation', text: 'Has green tea after lunch', source: 'stated', evidence: 'green tea after lunch', origin: 'owner', source_ref: 'owner, app-1' }, '2026-10-19T08:00:00Z');
      memory.add({ kind: 'observation', text: 'Tea again after dinner', source: 'stated', evidence: 'tea again after dinner', origin: 'owner', source_ref: 'owner, app-2' }, '2026-10-20T08:00:00Z');
      holdTopic(state.storage.sql, 'tea', '2026-10-18T08:00:00Z');
      openai.promotion = JSON.stringify({ constellations: [{ id: null, replaces: [], area: 'home', label: 'Evening ritual', summary: 'A warm drink after meals', strength: 0.7, spots: [1, 2] }], links: [], promoted: [] });
      expect(await createOwnerResponder('fixture', undefined, memory).promote('promote-2')).toContain('nodes0');
      expect(memory.nodes()).toEqual([]);
    });
  });
  it('a pending short topic whose stores now verify clean is settled by the purge job, and unrelated words survive', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('recover-held-topic')), async (_i, state) => {
      const sql = state.storage.sql;
      const memory = claimStore(sql, work => state.storage.transactionSync(work));
      episodeIndex(sql).add('app-1', OWNER_SAID, UNRELATED, 1);
      memory.add({ kind: 'fact', text: 'Works with a team', source: 'stated', evidence: 'The team holds steady', origin: 'owner', source_ref: 'owner, app-1' }, '2026-10-19T08:00:00Z');
      await state.storage.put('conv:1', { id: 'c1', ownerId: 'o', chatId: 'c', parentId: null, threadAnchorId: null, surface: 'app', modelPayload: UNRELATED, appPayload: UNRELATED, modelProjection: { mode: 'include' }, role: 'user' });
      holdTopic(sql, 'tea', '2026-10-18T08:00:00Z');
      const stores: ForgetStore[] = [{ name: 'conversation', run: async (texts) => (await redactConversationEntries(state.storage, texts, FORGOTTEN)).remaining }];
      expect(await forgetPurge({ sql, store: memory, stores, now: Date.now, arm: async () => undefined }).run()).toEqual({ settled: 1, pending: 0 });
      expect(memory.pendingTopics()).toEqual([]);
      expect(sql.exec<{ text: string }>('SELECT text FROM episodes').one().text).toBe(UNRELATED);
      expect(memory.allClaims().map(claim => [claim.text, claim.evidence])).toEqual([['Works with a team', 'The team holds steady']]);
      expect(await state.storage.get('conv:1')).toMatchObject({ modelPayload: UNRELATED, appPayload: UNRELATED });
    });
  });
});
