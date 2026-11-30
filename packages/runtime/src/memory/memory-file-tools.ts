import { readMemoryFileArgsSchema, rewriteMemoryFileArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, type MemoryFileName, type MemoryFileView, type ReadMemoryFileArgs, type RewriteMemoryFileArgs, type ToolHandler, type ToolName } from '@waldo/contracts';
import { numericHealthIn } from '../scribe/sanitiser';
import type { ToolDispatcherContext } from '../tools/dispatcher';
import { ground, type Claim } from './claims';
import { healthNumbersRefused } from './memory-file-fence';
import { tokensOf, writeAsWaldo, type MemoryFile, type MemoryFiles } from './memory-files';

// The brain's two tools over Waldo's memory files. Task workers are not given them: a worker proposes a change in its result
// and the brain writes it once. Every refusal says what to do next.
export type MemoryFileDeps = Readonly<{
  files: MemoryFiles;
  budgets: () => Readonly<Record<MemoryFileName, number>>;
  now: () => number;
  // The texts of the owner's own stated notes (origin owner, source stated), whose dated numbers stay the owner's to keep.
  ownerStated: () => readonly string[];
}>;

export const ownerStatedTexts = (claims: readonly Claim[]): string[] => claims.filter(claim => claim.origin === 'owner' || claim.source === 'stated').map(claim => claim.text);

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter(trigger => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(name));
const outsideIn = (ctx: ToolDispatcherContext | undefined) => ctx?.toolArgSourceTaint === 'external' || ctx?.carriedOutside === true;
const rejected = (error: string) => ({ ok: false as const, code: 'rejected' as const, error });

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
      const read = healthNumbersRefused(content, ctx?.healthReadNumbers, deps.ownerStated());
      if (read.length) return rejected(`The file carries ${read.join(', ')}, which this run read from the health plane. Readings stay on the health plane and are read live; say what they mean in words, without the number, and rewrite it.`);
      const outside = outsideIn(ctx);
      if (outside && numericHealthIn(content)) return rejected('This run read someone else\'s words, and the file carries a health reading, which is never kept from outside content. Say it in words, without the number, and rewrite it.');
      const budget = deps.budgets()[name];
      const written = writeAsWaldo(deps.files, { name, read_revision, content, reason, run_id: ctx?.turnId ?? null, at: deps.now(), budgetTokens: budget, outside, ...(owner_lines?.length ? { ownerLines: owner_lines } : {}) });
      if (written.ok) return { ok: true as const, data: { revision: written.file.revision, written: true as const }, source_taint: null };
      switch (written.code) {
        case 'stale_revision': {
          const current = deps.files.read(name);
          return rejected(current.written_by === 'forget'
            ? `The owner asked to forget something in ${name} since you read it (now revision ${written.current}). Do not write back anything from the file you read; read it again and start from what is there.`
            : `${name} changed since you read it (now revision ${written.current}${current.written_by === 'owner' ? ', edited by the owner' : ''}). Read it again and rewrite on top of that.`);
        }
        case 'owner_line_changed':
          return rejected(`The owner wrote these lines, and they must stay exactly as they are: ${written.lines.map(line => JSON.stringify(line)).join(', ')}. Keep them; put a suggestion on its own line beside one if you think it is out of date.`);
        case 'owner_line_missing':
          return rejected(`Every owner line must also be in the content: ${written.lines.map(line => JSON.stringify(line)).join(', ')}.`);
        case 'over_budget':
          return rejected(`${name} would be about ${written.tokens} tokens, over its budget of ${written.budget_tokens}. Condense it in your own words (merge, drop what no longer matters, keep owner lines) and rewrite it.`);
      }
    },
  } satisfies ToolHandler<RewriteMemoryFileArgs, { revision: number; written: true }, ToolDispatcherContext>,
] as const;
