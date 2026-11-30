import { readMemoryFileArgsSchema, rewriteMemoryFileArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, type MemoryFileName, type MemoryFileView, type ReadMemoryFileArgs, type RewriteMemoryFileArgs, type ToolHandler, type ToolName } from '@waldo/contracts';
import { numericHealthIn } from '../scribe/sanitiser';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { ground, statedReading, type Claim } from './claims';
import { healthLinesRefused } from './memory-file-fence';
import { memoryFileText } from './memory-files-context';
import { linesOf, tokensOf, writeAsWaldo, type MemoryFile, type MemoryFiles } from './memory-files';

// The brain's two tools over Waldo's memory files. Task workers are not given them: a worker proposes a change in its result
// and the brain writes it once. Every refusal says what to do next.
export type MemoryFileDeps = Readonly<{
  files: MemoryFiles;
  budgets: () => Readonly<Record<MemoryFileName, number>>;
  now: () => number;
  // The texts of the owner's own stated health notes (ownerStatedTexts), whose dated numbers stay the owner's to keep.
  ownerStated: () => readonly string[];
}>;

// Only a health note the owner stated vouches for a number: one they typed about anything else ("58 employees") vouches for
// nothing a health read returned.
export const ownerStatedTexts = (claims: readonly Claim[]): string[] =>
  claims.filter(claim => (claim.origin === 'owner' || claim.source === 'stated') && (claim.kind === 'health' || statedReading(claim))).map(claim => claim.text);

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
// The owner's own message words, in a turn that is theirs alone: what they say there vouches for its numbers.
const ownWords = (ctx: ToolDispatcherContext | undefined): string[] =>
  ctx?.ownerMessage?.ownWordsOnly && ctx.ownerMessage.words && !outsideIn(ctx) ? [ctx.ownerMessage.words] : [];

export const memoryFileView = (file: MemoryFile, budget: number): MemoryFileView => ({
  name: file.name, revision: file.revision, lines: file.lines.map(line => ({ ...line })), written_by: file.written_by, reason: file.reason,
  at: file.at === null ? null : new Date(file.at).toISOString(), budget_tokens: budget, tokens: tokensOf(file.lines),
});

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

export const memoryFileHandlers = (deps: MemoryFileDeps) => [
  {
    name: 'read_memory_file',
    description: 'Read one of your memory files (profile, health, constellation, notes) with each line\'s author, its revision and budget; pass revision for an earlier one.',
    schema: readMemoryFileArgsSchema,
    trigger_allowlist: allowlist('read_memory_file'),
    autonomy_gated: false,
    async handle({ name, revision }: ReadMemoryFileArgs) {
      const file = deps.files.read(name, revision);
      if (revision !== undefined && file.revision !== revision) return rejected(`There is no revision ${revision} of ${name}. Read it without revision for the current one.`);
      // A line a run wrote after reading someone else's words carries that into whatever reads it.
      return { ok: true as const, data: memoryFileView(file, deps.budgets()[name]), source_taint: file.lines.some(line => line.outside) ? 'external' as const : null };
    },
  } satisfies ToolHandler<ReadMemoryFileArgs, MemoryFileView, ToolDispatcherContext>,
  {
    name: 'rewrite_memory_file',
    description: 'Rewrite one of your memory files whole, one entry per line, with the revision you read and why. Keep every owner line exactly; suggest beside it.',
    schema: rewriteMemoryFileArgsSchema,
    trigger_allowlist: allowlist('rewrite_memory_file'),
    autonomy_gated: false,
    mutates_state: true,
    async handle({ name, read_revision, content, reason, owner_lines }: RewriteMemoryFileArgs, ctx?: ToolDispatcherContext) {
      const ownerRefusal = ownerLinesRefusal(owner_lines ?? [], ctx);
      if (ownerRefusal) return rejected(ownerRefusal);
      const read = healthLinesRefused(linesOf(content), ctx?.healthReadNumbers, [...deps.ownerStated(), ...ownWords(ctx)]);
      if (read.length) return rejected(`Line ${read.join(', ')} of the file carries a value this run read from the health plane. Readings stay on the health plane and are read live; say what they mean in words, without the number, and rewrite it.`);
      const outside = outsideIn(ctx);
      if (outside && numericHealthIn(content)) return rejected('This run read someone else\'s words, and the file carries a health reading, which is never kept from outside content. Say it in words, without the number, and rewrite it.');
      const budget = deps.budgets()[name];
      const written = writeAsWaldo(deps.files, { name, read_revision, content, reason, run_id: ctx?.turnId ?? null, at: deps.now(), budgetTokens: budget, outside, ...(owner_lines?.length ? { ownerLines: owner_lines } : {}) });
      if (written.ok) return { ok: true as const, data: { revision: written.file.revision, written: true as const }, source_taint: null };
      const current = deps.files.read(name);
      switch (written.code) {
        case 'stale_revision':
          return rejectedWith(current.written_by === 'forget'
            ? `The owner asked to forget something in ${name} since you read it (now revision ${written.current}). Do not write back anything from the file you read; start from the file as it is now, below.`
            : `${name} changed since you read it (now revision ${written.current}${current.written_by === 'owner' ? ', edited by the owner' : ''}). Rewrite on top of the file as it is now, below.`, current, budget);
        case 'owner_line_changed':
          return rejectedWith(`The owner wrote these lines, and they must stay exactly as they are: ${written.lines.map(line => JSON.stringify(line)).join(', ')}. Keep them; put a suggestion on its own line beside one if you think it is out of date. The file as it is now:`, current, budget);
        case 'owner_line_missing':
          return rejected(`Every owner line must also be in the content: ${written.lines.map(line => JSON.stringify(line)).join(', ')}.`);
        case 'over_budget':
          return rejected(`${name} would be about ${written.tokens} tokens, over its budget of ${written.budget_tokens}. Condense it in your own words (merge, drop what no longer matters, keep owner lines) and rewrite it.`);
      }
    },
  } satisfies ToolHandler<RewriteMemoryFileArgs, { revision: number; written: true }, ToolDispatcherContext>,
] as const;
