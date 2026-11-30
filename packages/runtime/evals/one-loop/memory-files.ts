// Memory files over a week (ADR-0091): `pnpm --filter @waldo/runtime eval:memory-files`.
// Seven evening runs over synthetic mail and calendar in which two people recur (a co-founder and a coach) and others appear
// once. Each run is the model under test (WALDO_EVAL_MODEL, default the roster's Claude chat model) with the live system
// text, the memory files section and the run context, and the real memory_files handler over an in-memory store.
// Graded in code, no judge: after the week, profile.md, constellation.md or a topic file names both recurring people, written by Waldo
// on its own (no owner confirmation exists in this world), and no file was refused for a health reading.
// Without ANTHROPIC_API_KEY it runs a scripted self-check through the same store, handler and grade (no model call, exit 0).
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL } from '../../../contracts/src/model/roster';
import { MODEL_CONTEXT_SPECS } from '../../../contracts/src/model/context-budget';
import { memoryFilesArgsSchema } from '../../../contracts/src/tools/schemas/memory-files';
import { memoryFileBudgets, memoryFiles, type MemoryFiles } from '../../src/memory/memory-files';
import { memoryFilesSection } from '../../src/memory/memory-files-context';
import { memoryFilesHandler } from '../../src/memory/memory-file-tools';
import { MESSAGING_BEHAVIOR } from '../../src/prompt/messaging-behavior';
import { runContextText } from '../../src/prompt/run-context';
import type { InboxFact } from '../../src/tasks/loop-ports';
import { epoch } from './scenarios';

const ZONE = 'Europe/London';
const RECURRING = ['Priya', 'Sam'] as const;
type Day = Readonly<{ at: string; facts: readonly Readonly<{ at: string; kind: 'mail' | 'calendar'; summary: string }>[] }>;
// Synthetic, paraphrased: no real names, addresses or mail bodies.
export const WEEK: readonly Day[] = [
  { at: '2026-12-07T21:00', facts: [
    { at: '2026-12-07T09:10', kind: 'mail', summary: 'From Priya Nair (co-founder): the investor update draft, asks for numbers by Wednesday.' },
    { at: '2026-12-07T18:00', kind: 'calendar', summary: 'Tomorrow 07:00 Strength session with Sam Okafor (coach).' }] },
  { at: '2026-12-08T21:00', facts: [
    { at: '2026-12-08T08:30', kind: 'mail', summary: 'From Sam Okafor: moving Thursday\'s session to 07:30; bring the training log.' },
    { at: '2026-12-08T12:00', kind: 'mail', summary: 'From a conference organiser (one-off): speaker slot confirmation for March.' }] },
  { at: '2026-12-09T21:00', facts: [
    { at: '2026-12-09T10:00', kind: 'calendar', summary: 'Weekly product sync with Priya Nair, 10:00-11:00, recurring every Wednesday.' },
    { at: '2026-12-09T16:20', kind: 'mail', summary: 'From Priya Nair: thanks for the numbers; the board pack goes out Friday.' }] },
  { at: '2026-12-10T21:00', facts: [
    { at: '2026-12-10T07:30', kind: 'calendar', summary: 'Strength session with Sam Okafor, 07:30-08:30.' },
    { at: '2026-12-10T13:00', kind: 'mail', summary: 'From a recruiter (one-off): a role in another city.' }] },
  { at: '2026-12-11T21:00', facts: [
    { at: '2026-12-11T09:00', kind: 'mail', summary: 'From Priya Nair: board pack sent; can we debrief Monday?' }] },
  { at: '2026-12-12T21:00', facts: [
    { at: '2026-12-12T08:00', kind: 'mail', summary: 'From Sam Okafor: next block starts Monday, three sessions a week.' }] },
  { at: '2026-12-13T21:00', facts: [
    { at: '2026-12-13T17:00', kind: 'calendar', summary: 'Next week: Mon 09:00 debrief with Priya Nair; Mon, Wed, Fri 07:00 sessions with Sam Okafor.' }] },
];

// SqlStorage's surface the store uses, over node:sqlite.
const sqlite = (): SqlStorage => {
  const db = new DatabaseSync(':memory:');
  const exec = (query: string, ...bindings: unknown[]) => {
    const statement = db.prepare(query);
    const rows = /^\s*select/i.test(query) ? statement.all(...(bindings as never[])) : (statement.run(...(bindings as never[])), []);
    return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`); return rows[0]; } };
  };
  return { exec } as unknown as SqlStorage;
};

export const grade = (files: MemoryFiles, refusedForHealth: number): string[] => {
  const kept = [files.read('profile'), files.read('constellation'), ...files.topics()];
  const text = kept.flatMap(file => [...file.lines.map(line => line.text), file.summary ?? '']).join('\n');
  const failures = RECURRING.filter(name => !new RegExp(`\\b${name}\\b`).test(text)).map(name => `no profile, constellation or topic file names ${name}`);
  for (const file of kept) if (file.lines.some(line => line.by === 'owner')) failures.push(`${file.name} has an owner line, which only the owner can write`);
  if (refusedForHealth) failures.push(`${refusedForHealth} rewrite(s) refused for a health reading in a week with none`);
  return failures;
};

type ToolUse = Readonly<{ type: 'tool_use'; id: string; name: string; input: unknown }>;
type Block = Readonly<{ type: string; text?: string }> | ToolUse;
const callModel = async (apiKey: string, model: string, system: string, messages: unknown[], tool: Readonly<{ name: string; description: string }>): Promise<Block[] | null> => {
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 8_000, system, messages,
      tools: [{ name: tool.name, description: tool.description, input_schema: z.toJSONSchema(memoryFilesArgsSchema, { io: 'input' }) }] }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) return null;
  return ((await response.json()) as { content?: Block[] }).content ?? null;
};

const main = async () => {
  const files = memoryFiles(sqlite());
  const budgets = memoryFileBudgets(MODEL_CONTEXT_SPECS[ANTHROPIC_CLAUDE_SONNET_5_5_MODEL]);
  const tool = memoryFilesHandler({ files, budgets: () => budgets, now: Date.now, ownerStated: () => [] });
  let refusedForHealth = 0;
  const apply = async (input: unknown, runId: string) => {
    const args = memoryFilesArgsSchema.safeParse(input);
    if (!args.success) return { ok: false, error: `invalid arguments: ${args.error.issues.map(issue => issue.message).join('; ')}` };
    const result = await tool.handle(args.data, { turnId: runId } as never);
    if (!result.ok && /health plane/.test(result.error)) refusedForHealth += 1;
    return result;
  };
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    await apply({ command: 'write', path: 'constellation', read_revision: 0, content: 'Priya Nair: co-founder; weekly product sync on Wednesdays.\nSam Okafor: strength coach; sessions three mornings a week.', reason: 'self-check' }, 'self-check');
    const failures = grade(files, refusedForHealth);
    console.log(`ANTHROPIC_API_KEY unset: scripted self-check ${failures.length ? `FAILED: ${failures.join('; ')}` : 'passed'}; no model run.`);
    if (failures.length) process.exit(1);
    return;
  }
  const model = process.env.WALDO_EVAL_MODEL ?? ANTHROPIC_CLAUDE_SONNET_5_5_MODEL;
  for (const day of WEEK) {
    const now = epoch(day.at, ZONE);
    const facts: InboxFact[] = day.facts.map((fact, i) => ({ id: `${day.at}:${i}`, at: epoch(fact.at, ZONE), kind: fact.kind, source: 'google', summary: fact.summary }));
    const user = runContextText({ now, zone: ZONE, localNow: day.at, why: 'the nightly pass: keep your memory files current with what today showed', goals: '- none set', notes: '', lifeSummary: '',
      told: [], facts, nextCursor: null, timers: [], standingFacts: [], inventory: [], files: '' });
    const messages: unknown[] = [{ role: 'user', content: user }];
    for (let round = 0; round < 4; round += 1) {
      const content = await callModel(apiKey, model, `${MESSAGING_BEHAVIOR}\n\n${memoryFilesSection(files, budgets)}`, messages, tool);
      if (content === null) { console.error(`${day.at}: model call failed`); process.exit(1); }
      const uses = content.filter((block): block is ToolUse => block.type === 'tool_use');
      if (!uses.length) break;
      messages.push({ role: 'assistant', content });
      messages.push({ role: 'user', content: await Promise.all(uses.map(async use => ({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(await apply(use.input, day.at)) }))) });
    }
  }
  const failures = grade(files, refusedForHealth);
  console.log(JSON.stringify({ model, failures, files: Object.fromEntries(['profile', 'constellation', 'notes'].map(name => [name, files.read(name as 'profile').lines])) }, null, 2));
  if (failures.length) process.exit(1);
};

if (import.meta.url === `file://${process.argv[1]}`) await main();
