import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, MODEL_CONTEXT_SPECS } from '@waldo/contracts';
import { describe, expect, it } from 'vitest';
import { memoryFileBudgets, memoryFiles, ownerEdit, writeAsWaldo } from '../src/memory/memory-files';

// ADR-0091 D3: four memory files in one owner-object table. Every write is a new revision, a write names the revision it read,
// a line the owner wrote is never overwritten, and a file past its budget is refused for Waldo to condense, never cut.
// Synthetic owner text throughout.
const AT = Date.parse('2026-11-30T09:00:00Z');
const inStore = (name: string, work: (sql: SqlStorage) => void | Promise<void>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => { await work(state.storage.sql); });
const BIG = 10_000;

describe('memory files: storage', () => {
  it('every write is a new revision, and a past revision reads back as it was', () => inStore('mf-revisions', sql => {
    const files = memoryFiles(sql);
    expect(files.read('profile')).toMatchObject({ revision: 0, lines: [] });
    const first = writeAsWaldo(files, { name: 'profile', read_revision: 0, content: 'Works in product at a design studio.', reason: 'first read', run_id: 'run-1', at: AT, budgetTokens: BIG, outside: false });
    expect(first).toMatchObject({ ok: true, file: { revision: 1, written_by: 'waldo' } });
    const second = writeAsWaldo(files, { name: 'profile', read_revision: 1, content: 'Works in product at a design studio.\nRuns on weekday mornings.', reason: 'learned the runs', run_id: 'run-2', at: AT + 1, budgetTokens: BIG, outside: false });
    expect(second).toMatchObject({ ok: true, file: { revision: 2 } });
    expect(files.read('profile').lines.map(line => line.text)).toEqual(['Works in product at a design studio.', 'Runs on weekday mornings.']);
    expect(files.read('profile', 1)).toMatchObject({ revision: 1, reason: 'first read', run_id: 'run-1', lines: [{ text: 'Works in product at a design studio.', by: 'waldo' }] });
    expect(sql.exec('SELECT count(*) AS n FROM memory_files').one().n).toBe(2);
  }));

  it('a write that names an older revision than the newest is refused with the current one', () => inStore('mf-stale', sql => {
    const files = memoryFiles(sql);
    writeAsWaldo(files, { name: 'notes', read_revision: 0, content: 'Watching the lease reply.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
    writeAsWaldo(files, { name: 'notes', read_revision: 1, content: 'Watching the lease reply.\nExpect it Friday.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
    expect(writeAsWaldo(files, { name: 'notes', read_revision: 1, content: 'Something else.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false })).toEqual({ ok: false, code: 'stale_revision', current: 2 });
    expect(files.read('notes').revision).toBe(2);
  }));

  it('a line the owner wrote survives: a rewrite that drops or changes it is refused, one that keeps it with a suggestion beside it is taken', () => inStore('mf-owner-lines', sql => {
    const files = memoryFiles(sql);
    writeAsWaldo(files, { name: 'profile', read_revision: 0, content: 'Works in product.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
    const edited = ownerEdit(files, { name: 'profile', read_revision: 1, content: 'Works in product.\nNo meetings before 10.', at: AT + 1 });
    expect(edited).toMatchObject({ ok: true, file: { revision: 2, written_by: 'owner', lines: [{ text: 'Works in product.', by: 'waldo' }, { text: 'No meetings before 10.', by: 'owner' }] } });
    for (const content of ['Works in product.', 'Works in product.\nNo meetings before 11.']) {
      expect(writeAsWaldo(files, { name: 'profile', read_revision: 2, content, reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false })).toEqual({ ok: false, code: 'owner_line_changed', lines: ['No meetings before 10.'] });
    }
    const kept = writeAsWaldo(files, { name: 'profile', read_revision: 2, content: 'Works in product, now leading a team.\nNo meetings before 10.\nSuggest: the team stand-up is at 9:30, so this may need a look.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false });
    expect(kept).toMatchObject({ ok: true, file: { revision: 3 } });
    expect(files.read('profile').lines.filter(line => line.by === 'owner').map(line => line.text)).toEqual(['No meetings before 10.']);
  }));

  it('Waldo writes an owner line only when given one grounded by the caller, and never marks its own words as the owner\'s', () => inStore('mf-owner-line-grant', sql => {
    const files = memoryFiles(sql);
    const written = writeAsWaldo(files, { name: 'profile', read_revision: 0, content: 'Prefers calls after lunch.\nLives in Pune.', reason: 'owner asked', run_id: 'turn-1', at: AT, budgetTokens: BIG, outside: false, ownerLines: ['Prefers calls after lunch.'] });
    expect(written).toMatchObject({ ok: true, file: { lines: [{ text: 'Prefers calls after lunch.', by: 'owner' }, { text: 'Lives in Pune.', by: 'waldo' }] } });
    expect(writeAsWaldo(files, { name: 'profile', read_revision: 1, content: 'Prefers calls after lunch.\nLives in Pune.', reason: 'r', run_id: null, at: AT, budgetTokens: BIG, outside: false, ownerLines: ['Not in the content.'] })).toEqual({ ok: false, code: 'owner_line_missing', lines: ['Not in the content.'] });
  }));

  it('a line written by a run that read someone else\'s words stays marked outside until the owner rewrites it; a kept line keeps its mark', () => inStore('mf-outside', sql => {
    const files = memoryFiles(sql);
    writeAsWaldo(files, { name: 'constellation', read_revision: 0, content: 'Sam Okafor: runs the venue booking.', reason: 'from a mail', run_id: 'run-1', at: AT, budgetTokens: BIG, outside: true });
    const next = writeAsWaldo(files, { name: 'constellation', read_revision: 1, content: 'Sam Okafor: runs the venue booking.\nPriya: the owner\'s co-founder.', reason: 'r', run_id: 'run-2', at: AT, budgetTokens: BIG, outside: false });
    expect(next).toMatchObject({ ok: true, file: { lines: [{ text: 'Sam Okafor: runs the venue booking.', outside: true }, { text: 'Priya: the owner\'s co-founder.', outside: false }] } });
    const edited = ownerEdit(files, { name: 'constellation', read_revision: 2, content: 'Sam Okafor: runs the venue booking and the catering.\nPriya: the owner\'s co-founder.', at: AT });
    expect(edited).toMatchObject({ ok: true, file: { lines: [{ by: 'owner', outside: false }, { by: 'waldo', outside: false }] } });
  }));

  it('a file past its budget is refused for Waldo to condense; nothing is cut', () => inStore('mf-budget', sql => {
    const files = memoryFiles(sql);
    const long = Array.from({ length: 60 }, (_, i) => `Line ${i} about the owner's week and what Waldo watches.`).join('\n');
    expect(writeAsWaldo(files, { name: 'notes', read_revision: 0, content: long, reason: 'r', run_id: null, at: AT, budgetTokens: 100, outside: false })).toMatchObject({ ok: false, code: 'over_budget', budget_tokens: 100 });
    expect(files.read('notes').revision).toBe(0);
    // An owner's own edit is never refused for size; the run shows it whole and asks Waldo to condense.
    expect(ownerEdit(files, { name: 'notes', read_revision: 0, content: long, at: AT })).toMatchObject({ ok: true });
    expect(files.read('notes').lines).toHaveLength(60);
  }));

  it('the card is about 2K tokens on every model; the files read on demand take their share of the active model\'s window', () => {
    const spec = MODEL_CONTEXT_SPECS[ANTHROPIC_CLAUDE_SONNET_5_5_MODEL];
    const budgets = memoryFileBudgets(spec);
    const total = Math.floor((spec.context_window_tokens - spec.output_reserve_tokens - spec.safety_margin_tokens) * 0.02);
    for (const other of Object.values(MODEL_CONTEXT_SPECS)) expect(memoryFileBudgets(other).profile).toBe(2_000);
    expect(budgets.notes + budgets.constellation + budgets.health).toBeLessThanOrEqual(total);
    expect(budgets.health).toBe(Math.floor(total * 0.2));
    expect(total).toBeGreaterThan(15_000);
    // A topic file, read when needed, gets half a percent of what is usable.
    expect(budgets.topic).toBe(Math.floor((spec.context_window_tokens - spec.output_reserve_tokens - spec.safety_margin_tokens) * 0.005));
  });
});
