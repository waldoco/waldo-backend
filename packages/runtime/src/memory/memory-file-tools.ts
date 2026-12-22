import { MODEL_CONTEXT_SPECS, memoryFilesArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, type ModelName, type MemoryFilesArgs, type MemoryFileView, type MemoryIndexView, type ToolHandler, type ToolName, type ToolResult } from '@waldo/contracts';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { ground, type ClaimStore } from './claims';
import { addOpenQuestions, memoryCardText, memoryFileText, memoryIndexText, memoryNowText, memoryTopText, seedMemoryFiles, seedStandingFiles, type OpenQuestion } from './memory-files-context';
import { budgetOf, editedContent, isCoreFile, linesOf, MEMORY_FILE_NAMES, memoryFileBudgets, memoryFiles, tokensOf, writeAsWaldo, type MemoryFile, type MemoryFileBudgets, type MemoryFiles } from './memory-files';
import { heldTopicsOf } from './forget-guard';
import { historyEpoch, memoryTop } from './memory-top';
import { moveOldNotes } from '../channels/waldo-notes';
import { seedKnowTheOwnerFile } from '../onboarding/know-the-owner';

// The brain's one tool over Waldo's memory files, modelled on Anthropic's memory tool: view (the index, or a file at any
// revision), a line edit (str_replace, insert), write, create, rename and retire, each with its own checks. Task workers are not given it: a worker proposes a
// change in its result and the brain writes it once. Every refusal says what to do next.
export type MemoryFileDeps = Readonly<{
  files: MemoryFiles;
  budgets: () => MemoryFileBudgets;
  now: () => number;
}>;

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter(trigger => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(name));
// As remember marks a run's note (tools/live/memory.ts ranByWaldo): a run whose prompt was the owner's own text reads as outside
// only once a tool read someone else's words, which adds an origin past the one it started with.
const outsideIn = (ctx: ToolDispatcherContext | undefined) => {
  const ownText = (ctx as { memoryRun?: { ownText?: boolean } } | undefined)?.memoryRun?.ownText === true;
  return (ctx?.toolArgSourceTaint === 'external' && !(ownText && (ctx.taintOrigins?.length ?? 2) <= 1)) || ctx?.carriedOutside === true;
};
const rejected = (error: string) => ({ ok: false as const, code: 'rejected' as const, error });
// A refusal that sends the model back to the file carries the file as it now stands: a run may have no read tool, and the
// copy in its context is from the run's start. A line from outside content keeps the result outside.
const rejectedWith = (error: string, file: MemoryFile, budget: number) => ({
  ...rejected(`${error}\n${memoryFileText(file, budget)}`), ...(file.lines.some(line => line.outside) ? { source_taint: 'external' as const } : {}),
});
// The owner's own message words, in a turn that is theirs alone: only they vouch for an owner line.
const ownWords = (ctx: ToolDispatcherContext | undefined): string[] =>
  ctx?.ownerMessage?.ownWordsOnly && ctx.ownerMessage.words && !outsideIn(ctx) ? [ctx.ownerMessage.words] : [];

export const memoryFileView = (file: MemoryFile, budget: number): MemoryFileView => ({
  path: file.name, revision: file.revision, lines: file.lines.map(line => ({ ...line })), summary: file.summary, retired: file.retired,
  written_by: file.written_by, reason: file.reason, at: file.at === null ? null : new Date(file.at).toISOString(), budget_tokens: budget, tokens: tokensOf(file.lines),
});

// The index: the core files and every topic file in use, by path with its summary, a page at a time and never cut.
export const memoryIndex = (files: MemoryFiles, page = 1): MemoryIndexView => {
  const entry = (file: MemoryFile) => ({ path: file.name, summary: file.summary, revision: file.revision, tokens: tokensOf(file.lines) });
  const { files: topics, more } = files.topicPage(page);
  return { core: MEMORY_FILE_NAMES.map(name => entry(files.read(name))), topics: topics.map(entry), page, more_pages: more };
};

// The owner's words become owner lines only in the owner's own turn, made of their own words with no one else's in it, and
// only where the line stands whole in what they wrote.
const ownerLinesRefusal = (lines: readonly string[], ctx: ToolDispatcherContext | undefined): string | null => {
  if (!lines.length) return null;
  const message = ctx?.ownerMessage;
  if (!message?.ownWordsOnly || !message.words || outsideIn(ctx)) {
    return 'Owner lines are written only when the owner asks in their own message, with nothing from anyone else in this turn. Write these as your own lines, without owner_lines.';
  }
  const loose = lines.filter(line => ground(line, { owner: message.words }) !== 'owner');
  return loose.length ? `These are not the owner's words from their message, so they cannot be owner lines: ${loose.map(line => JSON.stringify(line)).join(', ')}. Use their words exactly, or write them as your own lines.` : null;
};

type Done = Readonly<{ path: string; revision: number }>;
export const memoryFilesHandler = (deps: MemoryFileDeps) => {
  const budget = (path: string) => budgetOf(deps.budgets(), path);
  const changed = (file: MemoryFile): ToolResult<Done> => ({ ok: true, data: { path: file.name, revision: file.revision }, source_taint: null });

  const view = ({ path, revision, page }: MemoryFilesArgs): ToolResult<MemoryFileView | MemoryIndexView> => {
    if (path === undefined) {
      const index = memoryIndex(deps.files, page);
      // A summary written after reading someone else's words is outside text too: the index reads as outside when any file holds such a line.
      const outside = index.topics.some(entry => deps.files.read(entry.path).lines.some(line => line.outside));
      return { ok: true, data: index, source_taint: outside ? 'external' : null };
    }
    const file = deps.files.read(path, revision);
    if (revision !== undefined && file.revision !== revision) return rejected(`There is no revision ${revision} of ${path}. View it without revision for the current one.`);
    if (!isCoreFile(path) && file.revision === 0) return rejected(`There is no topic file ${path}. View the index to see the files there are, or create it.`);
    // Always the whole file, whatever the active model's budget: only writes are held to it.
    return { ok: true, data: memoryFileView(file, budget(path)), source_taint: file.lines.some(line => line.outside) ? 'external' : null };
  };

  const write = async (args: MemoryFilesArgs, ctx: ToolDispatcherContext | undefined, create: boolean): Promise<ToolResult<Done>> => {
    const path = args.path!, content = args.content!, reason = args.reason!;
    const ownerRefusal = ownerLinesRefusal(args.owner_lines ?? [], ctx);
    if (ownerRefusal) return rejected(ownerRefusal);
    const outside = outsideIn(ctx);
    const written = writeAsWaldo(deps.files, { name: path, read_revision: args.read_revision ?? 0, content, reason, run_id: ctx?.turnId ?? null, at: deps.now(), budgetTokens: budget(path), outside,
      ...(args.summary ? { summary: args.summary } : {}), ...(create ? { create: true } : {}), ...(args.owner_lines?.length ? { ownerLines: args.owner_lines } : {}) });
    if (written.ok) return changed(written.file);
    const current = deps.files.read(path);
    switch (written.code) {
      case 'exists': return rejectedWith(`${path} already exists. View it and write to it, or create the file under another name. As it is now:`, current, budget(path));
      case 'missing': return rejected(`There is no topic file ${path}. Create it first, with a summary.`);
      case 'retired': return rejected(`${path} is retired. Create it again to bring it back, or use another file.`);
      case 'stale_revision':
        return rejectedWith(current.written_by === 'forget'
          ? `The owner asked to forget something in ${path} since you read it (now revision ${written.current}). Do not write back anything from the file you read; start from the file as it is now, below.`
          : `${path} changed since you read it (now revision ${written.current}${current.written_by === 'owner' ? ', edited by the owner' : ''}). Write on top of the file as it is now, below.`, current, budget(path));
      case 'owner_line_changed':
        return rejectedWith(`The owner wrote these lines, and they must stay exactly as they are: ${written.lines.map(line => JSON.stringify(line)).join(', ')}. Keep them; put a suggestion on its own line beside one if you think it is out of date. The file as it is now:`, current, budget(path));
      case 'owner_line_missing':
        return rejected(`Every owner line must also be in the content: ${written.lines.map(line => JSON.stringify(line)).join(', ')}.`);
      case 'over_budget':
        return rejected(`${path} would be about ${written.tokens} tokens, over its budget of ${written.budget_tokens}. Condense it in your own words (merge, drop what no longer matters, keep owner lines) and write it again.`);
    }
  };

  // A line edit makes the whole file it leaves and writes it, so it keeps every check a whole-file write has: the revision
  // read, the owner's lines, the outside mark and the budget.
  const lineEdit = async (args: MemoryFilesArgs, ctx: ToolDispatcherContext | undefined): Promise<ToolResult<Done>> => {
    const path = args.path!, current = deps.files.read(path);
    if (!isCoreFile(path) && (current.revision === 0 || current.retired)) return rejected(`There is no topic file ${path} in use. View the index for the files there are, or create it.`);
    if (args.read_revision !== current.revision) return write({ ...args, content: '' }, ctx, false);
    const edit = editedContent(current, args.command === 'str_replace'
      ? { command: 'str_replace', old_str: args.old_str!, new_str: args.new_str! } : { command: 'insert', insert_line: args.insert_line!, insert_text: args.insert_text! });
    if (edit.ok) return write({ ...args, content: edit.content }, ctx, false);
    const why = edit.code === 'not_found' ? `That text is not in ${path}.`
      : edit.code === 'not_unique' ? `That text occurs more than once in ${path}; take in more of its line so it occurs once.`
        : `${path} has ${edit.lines} lines; insert after line 0 to ${edit.lines}.`;
    return rejectedWith(`${why} The file as it is now:`, current, budget(path));
  };

  const rename = (args: MemoryFilesArgs, ctx: ToolDispatcherContext | undefined): ToolResult<Done> => {
    const done = deps.files.rename({ from: args.path!, to: args.new_path!, read_revision: args.read_revision!, reason: args.reason!, run_id: ctx?.turnId ?? null, at: deps.now() });
    if (done.ok) return changed(done.file);
    if (done.code === 'stale_revision') return rejectedWith(`${args.path} changed since you read it (now revision ${done.current}). Rename it from the file as it is now:`, deps.files.read(args.path!), budget(args.path!));
    return rejected(done.code === 'exists' ? `${args.new_path} already exists. Pick another name, or write into that file.` : `There is no topic file ${args.path} in use. View the index for the files there are.`);
  };

  // Retiring a file with the owner's lines in it is the owner's call: only their own turn does it.
  const retire = (args: MemoryFilesArgs, ctx: ToolDispatcherContext | undefined): ToolResult<Done> => {
    const current = deps.files.read(args.path!);
    if (current.revision === 0 || current.retired) return rejected(`There is no topic file ${args.path} in use. View the index for the files there are.`);
    if (current.lines.some(line => line.by === 'owner') && !ownWords(ctx).length) return rejected(`${args.path} holds lines the owner wrote, so only the owner retires it. Ask them, or keep it.`);
    const done = deps.files.insert({ name: current.name, read_revision: args.read_revision!, lines: current.lines, retired: true, written_by: 'waldo', reason: args.reason!, run_id: ctx?.turnId ?? null, at: deps.now() });
    if (done.ok) return changed(done.file);
    return rejectedWith(`${args.path} changed since you read it (now revision ${done.current}). Retire it from the file as it is now:`, current, budget(current.name));
  };

  return {
    name: 'memory_files',
    description: 'Your memory files: view the index or a file (any revision); str_replace or insert to change lines, or write a whole file, with the revision read; create, rename or retire a topic file such as people/<name>.md. Keep owner lines exactly. Synced health series stay in get_health.',
    schema: memoryFilesArgsSchema,
    trigger_allowlist: allowlist('memory_files'),
    autonomy_gated: false,
    mutates_state: true,
    async handle(args: MemoryFilesArgs, ctx?: ToolDispatcherContext): Promise<ToolResult<unknown>> {
      switch (args.command) {
        case 'view': return view(args);
        case 'write': return write(args, ctx, false);
        case 'create': return write(args, ctx, true);
        case 'rename': return rename(args, ctx);
        case 'retire': return retire(args, ctx);
        case 'str_replace': case 'insert': return lineEdit(args, ctx);
      }
    },
  } satisfies ToolHandler<MemoryFilesArgs, unknown, ToolDispatcherContext>;
};

// What a request shows of the memory files: the top (the shared memory instructions, the card and the index) above the
// history, and the tail (what is on the owner's mind now, and any change to the card or index since the top was set) at the
// end of the newest message.
export type MemoryShown = Readonly<{ top: string; tail: string }>;

// One owner's memory files as the owner object wires them: what each request shows (seeded once from the owner's claims and the
// old notes page, then Waldo's own), and the one memory_files handler, which the compaction flush also uses. Given the history's
// history, the top holds as it was while that history stands (memory-top.ts), and what changed since rides the newest message;
// with none, it is current.
export const ownerMemoryFiles = (storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>, store: ClaimStore, chatModel: () => ModelName) => {
  const { sql } = storage, files = memoryFiles(sql), held = memoryTop(sql);
  return {
    section: (model: ModelName, history?: Parameters<typeof historyEpoch>[1]): MemoryShown => {
      const at = Date.now();
      seedMemoryFiles(files, store, at); moveOldNotes(storage, files, () => heldTopicsOf(store), at); seedKnowTheOwnerFile(files, at); seedStandingFiles(files, at);
      const budgets = memoryFileBudgets(MODEL_CONTEXT_SPECS[model]);
      const current = { card: memoryCardText(files, budgets), index: memoryIndexText(files) };
      const shown = history === undefined ? { ...current, changed: '' } : held(current, historyEpoch(model, history), at);
      return { top: memoryTopText(shown.card, shown.index), tail: [memoryNowText(files, budgets), shown.changed].filter(Boolean).join('\n\n') };
    },
    handler: memoryFilesHandler({ files, budgets: () => memoryFileBudgets(MODEL_CONTEXT_SPECS[chatModel()]), now: Date.now }),
    // What the nightly and weekly reviews propose to ask the owner, kept for the brain to ask when one fits.
    openQuestions: (questions: readonly OpenQuestion[], outside: boolean) => addOpenQuestions(files, questions, outside, memoryFileBudgets(MODEL_CONTEXT_SPECS[chatModel()]).topic, 'a review proposed it', Date.now()),
  };
};
