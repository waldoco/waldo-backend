import { z } from 'zod';

// Waldo's memory files (ADR-0091, amended for topic files and the card): four core files (profile, the card every run sees;
// health in words, constellation and notes, read when needed), and topic files Waldo creates on its judgment
// (people/<name>.md, projects/<name>.md, health/<thread>.md, or any other subject), listed in the index by name and summary.
// Every file is a list of lines that carry who wrote them; a write names the revision it read. The host keeps every owner
// line, refuses a file past its budget for Waldo to condense, and refuses a value the run read from the health plane. One
// tool, memory_files, with one command per call, modelled on Anthropic's memory tool: a whole-file write, or a line edit
// (str_replace, insert); the content ceiling is a wire bound only, the budget comes from the model's own window.
export const MEMORY_FILE_NAMES = ['profile', 'health', 'constellation', 'notes'] as const;
export const memoryFileNameSchema = z.enum(MEMORY_FILE_NAMES);
export type MemoryFileName = z.infer<typeof memoryFileNameSchema>;
export const MEMORY_TOPIC_PATH = /^[a-z][a-z0-9-]{1,30}\/[a-z0-9][a-z0-9-]{0,62}\.md$/;
export const memoryTopicPathSchema = z.string().regex(MEMORY_TOPIC_PATH, 'a topic file is folder/name.md in lowercase letters, digits and hyphens');
export const memoryFilePathSchema = z.union([memoryFileNameSchema, memoryTopicPathSchema]);
export type MemoryFilePath = z.infer<typeof memoryFilePathSchema>;
export const isMemoryTopicPath = (path: string): boolean => MEMORY_TOPIC_PATH.test(path);
export const MEMORY_FILE_CONTENT_MAX_CHARS = 40_000;
export const MEMORY_SUMMARY_MAX_CHARS = 200;

export const MEMORY_FILES_COMMANDS = ['view', 'write', 'create', 'rename', 'retire', 'str_replace', 'insert'] as const;
const required: Readonly<Record<(typeof MEMORY_FILES_COMMANDS)[number], readonly string[]>> = {
  view: [], write: ['path', 'read_revision', 'content', 'reason'], create: ['path', 'content', 'summary', 'reason'],
  rename: ['path', 'new_path', 'read_revision', 'reason'], retire: ['path', 'read_revision', 'reason'],
  str_replace: ['path', 'read_revision', 'old_str', 'new_str', 'reason'], insert: ['path', 'read_revision', 'insert_line', 'insert_text', 'reason'],
};
export const memoryFilesArgsSchema = z.strictObject({
  command: z.enum(MEMORY_FILES_COMMANDS).describe('view: the index, or one file (path), optionally at a past revision. str_replace: change one passage. insert: add lines after a line number. write: a whole file. create: a new topic file. rename or retire: a topic file.'),
  path: memoryFilePathSchema.optional().describe('profile, health, constellation, notes, or a topic file such as people/priya-nair.md.'),
  revision: z.int().min(1).optional().describe('view: a past revision of the file.'),
  page: z.int().min(1).optional().describe('view without path: a later page of the index.'),
  read_revision: z.int().min(0).optional().describe('write, rename, retire: the revision you read.'),
  content: z.string().max(MEMORY_FILE_CONTENT_MAX_CHARS).optional().describe('write, create: the whole file, one entry per line. Keep every owner line exactly.'),
  summary: z.string().trim().min(1).max(MEMORY_SUMMARY_MAX_CHARS).optional().describe('create, write: a topic file\'s one-line summary for the index.'),
  new_path: memoryTopicPathSchema.optional().describe('rename: the new topic path.'),
  old_str: z.string().min(1).max(MEMORY_FILE_CONTENT_MAX_CHARS).optional().describe('str_replace: the exact text to change; it must occur once in the file.'),
  new_str: z.string().max(MEMORY_FILE_CONTENT_MAX_CHARS).optional().describe('str_replace: what replaces it; empty removes it.'),
  insert_line: z.int().min(0).optional().describe('insert: the line to add after, counting from 1; 0 puts it first.'),
  insert_text: z.string().min(1).max(MEMORY_FILE_CONTENT_MAX_CHARS).optional().describe('insert: the lines to add.'),
  reason: z.string().trim().min(1).max(300).optional().describe('Why, in a few words.'),
  owner_lines: z.array(z.string().trim().min(1).max(500)).max(20).optional()
    .describe('write, create: lines the owner asked you to put in, word for word from their message in this turn.'),
}).superRefine((args, ctx) => {
  for (const field of required[args.command]) {
    if ((args as Record<string, unknown>)[field] === undefined) ctx.addIssue({ code: 'custom', path: [field], message: `${args.command} needs ${field}` });
  }
  if ((args.command === 'create' || args.command === 'rename' || args.command === 'retire') && args.path !== undefined && !isMemoryTopicPath(args.path)) {
    ctx.addIssue({ code: 'custom', path: ['path'], message: `${args.command} is for topic files; the four core files always exist` });
  }
});
export type MemoryFilesArgs = z.infer<typeof memoryFilesArgsSchema>;

export const memoryLineSchema = z.strictObject({ text: z.string(), by: z.enum(['waldo', 'owner']), outside: z.boolean() });
export const memoryFileViewSchema = z.strictObject({
  path: memoryFilePathSchema,
  revision: z.int().min(0),
  lines: z.array(memoryLineSchema),
  summary: z.string().nullable(),
  retired: z.boolean(),
  written_by: z.enum(['waldo', 'owner', 'forget']),
  reason: z.string(),
  at: z.string().nullable(),
  budget_tokens: z.int().min(0),
  tokens: z.int().min(0),
});
export type MemoryFileView = z.infer<typeof memoryFileViewSchema>;
export const memoryIndexEntrySchema = z.strictObject({ path: memoryFilePathSchema, summary: z.string().nullable(), revision: z.int().min(0), tokens: z.int().min(0) });
export const memoryIndexViewSchema = z.strictObject({
  core: z.array(memoryIndexEntrySchema),
  topics: z.array(memoryIndexEntrySchema),
  page: z.int().min(1),
  more_pages: z.boolean(),
});
export type MemoryIndexView = z.infer<typeof memoryIndexViewSchema>;
