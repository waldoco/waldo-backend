import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildSessionState, type LLMToolCall, type TriggerType } from '@waldo/contracts';
import { runToolLoop } from '../src/conversation/tool-loop';
import { forgetMemoryFiles, memoryFiles, writeAsWaldo } from '../src/memory/memory-files';
import { addOpenQuestions, memoryCardText, memoryIndexText, NOW_FILE, OPEN_QUESTIONS_FILE, seedStandingFiles } from '../src/memory/memory-files-context';
import { memoryFilesHandler } from '../src/memory/memory-file-tools';
import { historyEpoch, memoryTop, TOP_HOLDS_MS } from '../src/memory/memory-top';
import { sanitise } from '../src/scribe/sanitiser';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';
import { ensureSchema } from '../src/tracer/schema';

// The memory layout of 19 December: a small card and an index at the top of every request, held as they were while a history
// stands, what changed since shown at the end of the newest message, and line edits through the one memory_files tool.
// Synthetic owner text.
const T0 = Date.parse('2031-04-09T07:00:00Z');
const BUDGETS = { profile: 2000, notes: 2000, constellation: 2000, health: 2000, topic: 2000 };
const inObject = <T,>(name: string, work: (sql: SqlStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql); });
const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
const ctx: ToolDispatcherContext = { authenticatedUserId: 'owner-1', trigger: 'user_message' as TriggerType, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null,
  sanitise, hasApproval: () => true, turnId: 'turn_1', egressAllowlist: [], session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: T0 }) };
const call = (id: string, args: unknown): LLMToolCall => ({ call_id: id, name: 'memory_files', arguments: JSON.stringify(args) });
const write = (files: ReturnType<typeof memoryFiles>, name: string, content: string) =>
  writeAsWaldo(files, { name, read_revision: files.read(name).revision, content, reason: 'r', run_id: null, at: T0, budgetTokens: 2000, outside: false });

describe('the card and index at the top', () => {
  it('hold as they were while the history stands; a change since shows line by line, and a new history takes them as they are', () => inObject('card-top-holds', sql => {
    const files = memoryFiles(sql);
    write(files, 'profile', 'Name: Ada.\nPrefers mornings for deep work.');
    const current = () => ({ card: memoryCardText(files, BUDGETS), index: memoryIndexText(files) });
    const top = memoryTop(sql);
    const history = [{ role: 'user', content: 'First words of this conversation.' }];
    const first = top(current(), historyEpoch('m', history), T0);
    expect(first.changed).toBe('');

    write(files, 'profile', 'Name: Ada.\nPrefers afternoons for deep work.');
    const held = top(current(), historyEpoch('m', history), T0 + 60_000);
    expect(held.card).toBe(first.card);
    expect(held.changed).toContain('+ Prefers afternoons for deep work.');
    expect(held.changed).toContain('- Prefers mornings for deep work.');

    // A stepped cut (a new first message) rewrites the history anyway: the top is taken again, as it is now.
    const cut = top(current(), historyEpoch('m', [{ role: 'user', content: 'A later first message.' }]), T0 + 120_000);
    expect(cut.card).toContain('Prefers afternoons');
    expect(cut.changed).toBe('');
    // So does a cache that has lapsed.
    expect(top(current(), historyEpoch('m', history), T0 + 60_000 + TOP_HOLDS_MS + 1).changed).toBe('');
  }));

  it('a forget drops what the top holds, so the next request shows the files as they are', () => inObject('card-top-forget', sql => {
    const files = memoryFiles(sql);
    write(files, 'profile', 'Name: Ada.\nSees Dr Rao about the knee.');
    const current = () => ({ card: memoryCardText(files, BUDGETS), index: memoryIndexText(files) });
    const top = memoryTop(sql), epoch = historyEpoch('m', [{ role: 'user', content: 'Hello.' }]);
    top(current(), epoch, T0);
    forgetMemoryFiles(sql, ['knee'], T0 + 1_000);
    const after = top(current(), epoch, T0 + 2_000);
    expect(after.card).not.toContain('knee');
    expect(after.changed).toBe('');
  }));

  it('the index names every place with when to read it; the now and open-questions files are listed, not loaded', () => inObject('card-index', sql => {
    const files = memoryFiles(sql);
    seedStandingFiles(files, T0);
    write(files, 'health', 'Knee surgery 2029; avoid running downhill.');
    const index = memoryIndexText(files);
    for (const place of ['health', 'constellation', 'notes', NOW_FILE, OPEN_QUESTIONS_FILE, 'search_episodes', 'get_health', 'told_today', 'query_calendar']) expect(index).toContain(place);
    expect(index).not.toContain('Knee surgery');
  }));
});

describe('line edits through memory_files', () => {
  it('str_replace and insert change one line each and keep the owner\'s lines; a stale revision or a missing line is refused with the file', () => inObject('card-line-edits', async sql => {
    const files = memoryFiles(sql);
    files.insert({ name: 'profile', read_revision: 0, lines: [{ text: 'Never book before 9.', by: 'owner', outside: false }, { text: 'Runs on Sundays.', by: 'waldo', outside: false }],
      written_by: 'owner', reason: 'seed', run_id: null, at: T0 });
    const handler = memoryFilesHandler({ files, budgets: () => BUDGETS, now: () => T0 });
    const script = [
      [call('c1', { command: 'str_replace', path: 'profile', read_revision: 1, old_str: 'Runs on Sundays.', new_str: 'Runs on Saturdays.', reason: 'they moved it' })],
      [call('c2', { command: 'insert', path: 'profile', read_revision: 2, insert_line: 2, insert_text: 'Inner circle: Sam, Priya.', reason: 'people pass' })],
      [call('c3', { command: 'str_replace', path: 'profile', read_revision: 3, old_str: 'Never book before 9.', new_str: 'Book any time.', reason: 'try' })],
      [call('c4', { command: 'str_replace', path: 'profile', read_revision: 1, old_str: 'Runs on Saturdays.', new_str: 'x', reason: 'stale' })],
      [call('c5', { command: 'str_replace', path: 'profile', read_revision: 3, old_str: 'Swims daily.', new_str: 'x', reason: 'missing' })],
    ];
    const events: Array<{ name: string; ok: boolean; output: string }> = [];
    let round = 0;
    await runToolLoop({ handlers: [handler] as never, ctx, maxSteps: 8, onTool: event => events.push({ name: event.call.name, ok: event.ok, output: JSON.stringify(event) }),
      step: async () => (round < script.length ? { text: '', tool_calls: script[round++]! } : { text: 'Done.' }) });
    expect(events.map(event => event.ok)).toEqual([true, true, false, false, false]);
    expect(events[2]!.output).toContain('The owner wrote these lines');
    expect(events[4]!.output).toContain('Swims daily.');
    expect(files.read('profile').lines).toEqual([
      { text: 'Never book before 9.', by: 'owner', outside: false },
      { text: 'Runs on Saturdays.', by: 'waldo', outside: false },
      { text: 'Inner circle: Sam, Priya.', by: 'waldo', outside: false },
    ]);
  }));
});

describe('open questions from the reviews', () => {
  it('land as lines in the open-questions file with their why, after what is there', () => inObject('card-open-questions', sql => {
    const files = memoryFiles(sql);
    expect(addOpenQuestions(files, [{ question: 'Does coffee after 2 keep you up?', why: 'two late nights followed afternoon coffee' }], false, 2000, 'nightly review', T0)).toMatchObject({ ok: true });
    expect(addOpenQuestions(files, [{ question: 'Is Sunday your rest day?', why: 'no workouts on three Sundays' }], true, 2000, 'weekly review', T0 + 1)).toMatchObject({ ok: true });
    expect(files.read(OPEN_QUESTIONS_FILE).lines.map(line => line.text)).toEqual([
      'Does coffee after 2 keep you up? (why: two late nights followed afternoon coffee)',
      'Is Sunday your rest day? (why: no workouts on three Sundays)',
    ]);
  }));
});
