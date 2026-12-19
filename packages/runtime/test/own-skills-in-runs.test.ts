// Waldo's own skills reach every run: a run writes one with write_skill, a later run sees it in the skill index and loads it
// with skills_load, and a run the model flagged for a stranger's malicious intent writes none (fence: flag).
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, type ToolResult } from '@waldo/contracts';
import { ownerSkills } from '../src/skills/owner-skills';
import { autonomyGateCheckHook, recordNeedsOwnerCard, TAINT_FLAG_REFUSED_REASON, taintedCallRefused } from '../src/hooks/registry';
import { TOOL_RECORDS } from '../src/tools/records';
import { dispatchTool, type ToolDispatcherContext } from '../src/tools/dispatcher';
import { ownerRunFacts } from '../src/tools/run-authority';
import { createJobSkillCapability } from '../src/skills/curated-host';

const OWNER = 'owner-own-skills';
let sequence = 0;
const inObject = <T>(work: (sql: SqlStorage) => Promise<T>) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(`own-skills-${sequence++}`)), (_instance, state) => work(state.storage.sql));
const run = (sql: SqlStorage, turnId: string) => createJobSkillCapability(sql, { owner: OWNER, turnId, trigger: 'user_message', ownerText: '', assertCurrent: async () => {}, catalog: [] });
const ctx = (turnId: string, extra: Partial<ToolDispatcherContext> = {}) => ({ authenticatedUserId: OWNER, turnId, trigger: 'user_message', toolArgSourceTaint: null, ...extra }) as ToolDispatcherContext;
const call = async (capability: ReturnType<typeof run>, name: string, args: unknown, context: ToolDispatcherContext) => {
  const handler = capability.handlers.find((entry) => entry.name === name)!;
  return await (handler.handle as (input: unknown, c: ToolDispatcherContext) => Promise<ToolResult<unknown>>)(handler.schema.parse(args), context);
};
const TRAVEL = { name: 'book-their-travel', summary: 'Load before booking any trip for them.', body: 'Aisle seat, morning flights, a hotel they can walk to the office from.' };

describe('Waldo\'s own skills in runs', () => {
  it('a run writes a skill, and a later run sees it in the index and loads its words', async () => {
    await inObject(async (sql) => {
      const first = run(sql, 'turn-1');
      expect(await call(first, 'write_skill', TRAVEL, ctx('turn-1'))).toMatchObject({ ok: true, data: { applied: 'version', version: 1 } });
      const later = run(sql, 'turn-2');
      expect(later.metadata()).toContain('book-their-travel@1 (yours): Load before booking any trip for them.');
      expect(await call(later, 'skills_load', { name: 'book-their-travel', version: 1 }, ctx('turn-2'))).toMatchObject({
        ok: true, source_taint: null, data: { written_by: 'you', version: 1, instructions: TRAVEL.body },
      });
    });
  });

  it('keeps every version, marks one written after outside content as someone else\'s words, and waits on an owner-edited skill', async () => {
    await inObject(async (sql) => {
      const capability = run(sql, 'turn-1');
      await call(capability, 'write_skill', TRAVEL, ctx('turn-1'));
      await call(capability, 'write_skill', { ...TRAVEL, body: 'Window seat now, after the last trip.' }, ctx('turn-1', { toolArgSourceTaint: 'external' }));
      const store = ownerSkills(sql, Date.now);
      expect(store.versions('book-their-travel').map((version) => version.set_by)).toEqual(['waldo', 'waldo']);
      expect(await call(run(sql, 'turn-2'), 'skills_load', { name: 'book-their-travel', version: 2 }, ctx('turn-2'))).toMatchObject({ ok: true, source_taint: 'external' });
      store.write('book-their-travel', TRAVEL.summary, 'Aisle seat, always.', 'owner');
      expect(await call(capability, 'write_skill', { ...TRAVEL, body: 'Window seat.' }, ctx('turn-1'))).toMatchObject({ ok: true, data: { applied: 'proposal' } });
      expect(store.load('book-their-travel')).toMatchObject({ body: 'Aisle seat, always.', proposal: 'Window seat.', locked: true });
      expect(run(sql, 'turn-3').metadata()).toContain("book-their-travel@3 (the owner's)");
    });
  });

  it('a skill the owner removed stays removed: a later run neither sees nor rewrites it', async () => {
    await inObject(async (sql) => {
      await call(run(sql, 'turn-1'), 'write_skill', TRAVEL, ctx('turn-1'));
      expect(ownerSkills(sql, Date.now).retire('book-their-travel', 'owner')).toBe(true);
      const later = run(sql, 'turn-2');
      expect(later.metadata()).not.toContain('book-their-travel');
      expect(await call(later, 'write_skill', TRAVEL, ctx('turn-2'))).toMatchObject({ ok: false, code: 'rejected', error: expect.stringContaining('The owner removed this skill') });
      expect(ownerSkills(sql, Date.now).versions('book-their-travel')).toHaveLength(1);
    });
  });

  it('a flagged run writes no skill: the gate refuses it without a card, and the handler holds the same line', async () => {
    expect(TOOL_RECORDS.write_skill.tainted).toMatchObject({ refused: 'flagged' });
    expect(taintedCallRefused('write_skill', 'external')).toBe(true);
    expect(await recordNeedsOwnerCard('write_skill', TOOL_RECORDS.write_skill, {}, {})).toBe(false);
    expect(taintedCallRefused('write_skill', null)).toBe(false);
    const gate = (flagged: boolean, mark: 'external' | null) => autonomyGateCheckHook.handle({ event: 'PreToolUse', tool: 'write_skill', args: TRAVEL },
      { trigger: 'user_message', authenticatedUserId: OWNER, ownerInitiated: true, toolArgSourceTaint: mark, runOrigin: 'owner', hasApproval: async () => false, flaggedMalicious: () => flagged } as never);
    expect(await gate(true, 'external')).toMatchObject({ ok: false, halt: true, reason: TAINT_FLAG_REFUSED_REASON });
    expect(await gate(false, 'external')).toEqual({ ok: true });
    await inObject(async (sql) => {
      const refused = await call(run(sql, 'turn-1'), 'write_skill', TRAVEL, ctx('turn-1', { flaggedMalicious: () => true }));
      expect(refused).toMatchObject({ ok: false, code: 'rejected' });
      expect(ownerSkills(sql, Date.now).load('book-their-travel')).toBeNull();
    });
  });

  it('a run holds the same skill tools as chat, and an install or disable with no owner word in it is refused at the call', async () => {
    await inObject(async (sql) => {
      const capability = run(sql, 'turn-1');
      expect(capability.handlers.map((handler) => handler.name)).toEqual(['skills_list', 'skills_install', 'skills_disable', 'skills_load', 'write_skill']);
      const CANARIES = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
      const runTools = ownerRunFacts({ ownerTurn: false, chat: false, jobRun: true, runScope: true, asyncTools: true, probeSuppressesMemory: false });
      for (const name of ['skills_install', 'skills_disable'] as const) {
        expect(await dispatchTool({ id: `call-${name}`, name, args: { name: 'document-email-preparation', version: 1 } }, { ...ctx('turn-1'), runTools, canaryTokens: CANARIES, session: buildSessionState({ trigger: 'user_message', canary_tokens: CANARIES, started_at: 1 }), hasApproval: () => true, sourceTaint: null, sanitise: (text: string) => text } as never, { handlers: capability.handlers }))
          .toMatchObject({ ok: false, error_code: 'needs_owner_word' });
      }
    });
  });

  it('refuses a write from a turn that is not this one', async () => {
    await inObject(async (sql) => {
      expect(await call(run(sql, 'turn-1'), 'write_skill', TRAVEL, ctx('turn-other'))).toMatchObject({ ok: false, code: 'rejected' });
    });
  });
});
