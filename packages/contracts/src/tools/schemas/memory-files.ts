import { z } from 'zod';

// Waldo's memory files (ADR-0091): profile, health (in words), constellation and notes, each a list of lines that carry who
// wrote them. A rewrite names the revision it read, so a write made since is never overwritten unseen. The host keeps every
// owner line, refuses a file past its budget for Waldo to condense, and refuses a health reading the run read from the
// health plane. The content ceiling is a wire bound only; the budget the model is held to comes from its own window.
export const MEMORY_FILE_NAMES = ['profile', 'health', 'constellation', 'notes'] as const;
export const memoryFileNameSchema = z.enum(MEMORY_FILE_NAMES);
export type MemoryFileName = z.infer<typeof memoryFileNameSchema>;
export const MEMORY_FILE_CONTENT_MAX_CHARS = 40_000;

export const readMemoryFileArgsSchema = z.strictObject({
  name: memoryFileNameSchema,
  revision: z.int().min(1).optional().describe('A past revision to read; omit for the current file.'),
});
export type ReadMemoryFileArgs = z.infer<typeof readMemoryFileArgsSchema>;

export const rewriteMemoryFileArgsSchema = z.strictObject({
  name: memoryFileNameSchema,
  read_revision: z.int().min(0).describe('The revision you read (0 when the file was empty).'),
  content: z.string().max(MEMORY_FILE_CONTENT_MAX_CHARS).describe('The whole file, one entry per line. Keep every owner line exactly.'),
  reason: z.string().trim().min(1).max(300).describe('Why it changed, in a few words.'),
  owner_lines: z.array(z.string().trim().min(1).max(500)).max(20).optional()
    .describe('Lines the owner asked you to put in, word for word from their message in this turn.'),
});
export type RewriteMemoryFileArgs = z.infer<typeof rewriteMemoryFileArgsSchema>;

export const memoryLineSchema = z.strictObject({ text: z.string(), by: z.enum(['waldo', 'owner']), outside: z.boolean() });
export const memoryFileViewSchema = z.strictObject({
  name: memoryFileNameSchema,
  revision: z.int().min(0),
  lines: z.array(memoryLineSchema),
  written_by: z.enum(['waldo', 'owner', 'forget']),
  reason: z.string(),
  at: z.string().nullable(),
  budget_tokens: z.int().min(0),
  tokens: z.int().min(0),
});
export type MemoryFileView = z.infer<typeof memoryFileViewSchema>;
