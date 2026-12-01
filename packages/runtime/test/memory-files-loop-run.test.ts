import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, TOOL_PERMISSIONS, type LLMToolCall, type TriggerType } from '@waldo/contracts';
import { runToolLoop } from '../src/conversation/tool-loop';
import { memoryFiles, writeAsWaldo } from '../src/memory/memory-files';
import { memoryFilesSection } from '../src/memory/memory-files-context';
import { memoryFilesHandler } from '../src/memory/memory-file-tools';
import { Scheduler } from '../src/scheduler/multiplexer';
import { sanitise } from '../src/scribe/sanitiser';
import { productionDeps } from '../src/seams/deps';
import { loopJobs, zonedMinute } from '../src/tasks/loop-jobs';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { loopRunTools } from '../src/tasks/loop-run';
import { runLoopTimer, seedLoop, type OneLoopDeps } from '../src/tasks/one-loop';
import { runLease } from '../src/tasks/run-lease';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { harnessToolLoader, USE_TOOL } from '../src/tools/loader';
import { ensureSchema } from '../src/tracer/schema';
import { nothingToSend } from './helpers/run-end';

// Under ACL option (a) the memory files must be in every loop run's own starting context, and the one memory_files tool must
// be reachable from a loop run, through use_tool as well as by name. Synthetic owner text.
const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);
const BUDGETS = { profile: 2000, notes: 2000, constellation: 2000, health: 2000, topic: 2000 };
const inObject = <T,>(name: string, work: (sql: SqlStorage, storage: DurableObjectStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql, state.storage); });

describe('the memory files in a loop run', () => {
  it('stand first in the run\'s starting context, in place of the notes, with the topic index', () => inObject('mf-loop-context', async (sql, storage) => {
    const files = memoryFiles(sql);
    writeAsWaldo(files, { name: 'profile', read_revision: 0, content: 'Training for a half marathon in December.', reason: 'r', run_id: null, at: T0, budgetTokens: 2000, outside: false });
    writeAsWaldo(files, { name: 'people/priya-nair.md', read_revision: 0, create: true, summary: 'Priya Nair, co-founder', content: 'Co-founder.', reason: 'r', run_id: null, at: T0, budgetTokens: 2000, outside: false });
    const prompts: string[] = [];
    const clock = { now: T0 };
    let id = 0;
    const scheduler = new Scheduler(sql, storage, { ...productionDeps(), now: () => clock.now });
    const deps: OneLoopDeps = {
      jobs: loopJobs(sql, scheduler, () => clock.now), lease: runLease(sql, () => clock.now), inbox: memoryInbox(), told: memoryToldToday(), outbox: memoryOutbox(),
      life: { summary: () => 'Life model: nothing yet.', goals: () => '- run the half' }, now: () => clock.now, zone: () => ZONE, localNow: () => '2026-11-30T07:30',
      notes: () => 'Old notes page.', files: () => memoryFilesSection(files, BUDGETS),
      standingFacts: async () => [], inventory: () => [], consent: () => true, quietUntil: () => null,
      run: async (_t, text) => { prompts.push(text); return nothingToSend('nothing new'); }, record: () => {}, newId: () => String(++id),
    };
    await seedLoop(deps);
    clock.now = T0 + 6 * 3_600_000;
    await scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(deps, entry.payload_refs.id!); } });
    expect(prompts.length).toBeGreaterThan(0);
    const first = prompts[0]!;
    expect(first.indexOf('<profile revision="1"')).toBeGreaterThanOrEqual(0);
    expect(first.indexOf('<profile revision="1"')).toBeLessThan(first.indexOf('Now: '));
    expect(first).toContain('Training for a half marathon in December.');
    expect(first).toContain('- people/priya-nair.md (revision 1): Priya Nair, co-founder');
    expect(first).not.toContain('Your notes:');
  }));

  it('memory_files is on the loop run\'s list and runs through use_tool as by name', () => inObject('mf-loop-tool', async sql => {
    expect(loopRunTools(false)).toContain('memory_files');
    expect(TOOL_PERMISSIONS.user_message).toContain('memory_files');
    const files = memoryFiles(sql);
    const handler = memoryFilesHandler({ files, budgets: () => BUDGETS, now: () => T0, ownerStated: () => [] });
    const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
    const ctx: ToolDispatcherContext = { authenticatedUserId: 'owner-1', trigger: 'user_message' as TriggerType, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null,
      sanitise, hasApproval: () => true, turnId: 'loop_1', egressAllowlist: [], session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: T0 }) };
    const call = (id: string, name: string, args: unknown): LLMToolCall => ({ call_id: id, name, arguments: JSON.stringify(args) });
    const script = [[call('c1', USE_TOOL, { name: 'memory_files', arguments: { command: 'write', path: 'notes', read_revision: 0, content: 'Watching the lease reply.', reason: 'first notes' } })],
      [call('c2', 'memory_files', { command: 'view', path: 'notes' })]];
    const events: Array<{ name: string; ok: boolean }> = [];
    let round = 0;
    await runToolLoop({ handlers: [handler] as never, ctx, maxSteps: 6, loader: tools => harnessToolLoader(tools), onTool: event => events.push({ name: event.call.name, ok: event.ok }),
      step: async () => (round < script.length ? { text: '', tool_calls: script[round++]! } : { text: 'Done.' }) });
    expect(events.every(event => event.ok)).toBe(true);
    expect(files.read('notes')).toMatchObject({ revision: 1, lines: [{ text: 'Watching the lease reply.', by: 'waldo' }] });
  }));
});
