import type { ImportSource, InboxFactInput } from '@waldo/contracts';
import { dropAppUpload, readAppUpload, waitingAppUpload } from '../channels/app-uploads';
import type { UploadKeeper } from '../channels/upload-keeper';
import { memoryImportFact } from '../memory/import-fact';

type SyncKv = DurableObjectStorage['kv'];
export type MemoryFileDeps = Readonly<{
  kv: SyncKv; owner: string; now(): number;
  // Keeps the bytes in the owner's workspace as their own upload, bounded by a workspace file's size.
  keep: UploadKeeper;
  appendFacts(facts: readonly InboxFactInput[]): Promise<number>;
}>;
export type MemoryTextDeps = Pick<MemoryFileDeps, 'now' | 'keep' | 'appendFacts'>;
export type MemoryFileKept =
  | Readonly<{ status: 'kept'; file_id: string; revision: number }>
  | Readonly<{ status: 'not_found' | 'unsupported_type' | 'too_large' | 'workspace_full' | 'unavailable' }>;

// A memory or notes file is text: a .md or .txt name, or a text/plain or text/markdown upload. read_import reads it as one
// document of paragraphs, page by page.
const TEXT_NAME = /\.(md|markdown|txt)$/i;
const TEXT_TYPES: ReadonlySet<string> = new Set(['text/plain', 'text/markdown']);

// The owner's memory or notes file from onboarding: a staged chat upload, kept whole in their workspace as their own upload,
// then announced to the loop as one memory_import fact that names the kept file and the tool that reads it, never its words.
// The staged copy goes only once the fact is in, so a failure before then leaves it for the owner to retry while it waits.
export const keepMemoryFile = async (deps: MemoryFileDeps, uploadId: string, source: ImportSource): Promise<MemoryFileKept> => {
  const upload = waitingAppUpload(deps.kv, uploadId, deps.owner, deps.now());
  if (!upload) return { status: 'not_found' };
  if (!TEXT_NAME.test(upload.name) && !TEXT_TYPES.has(upload.mime)) return { status: 'unsupported_type' };
  const kept = await deps.keep({ bytes: readAppUpload(deps.kv, uploadId), filename: upload.name, mime: TEXT_TYPES.has(upload.mime) ? upload.mime : null, key: `onboarding-memory:${uploadId}` });
  if (kept.status !== 'saved') return { status: kept.status === 'not_saved' ? 'unavailable' : kept.status };
  await deps.appendFacts([memoryImportFact({ source, fileId: kept.file_id, revision: kept.revision, path: kept.path, at: deps.now() })]);
  dropAppUpload(deps.kv, uploadId);
  return { status: 'kept', file_id: kept.file_id, revision: kept.revision };
};

// Memory pasted in place, kept the memory-file way: the text whole as a .md file in the owner's workspace, as their own upload,
// then one memory_import fact that wakes a run to read it. The request id keys the kept copy, so a retry is the same file.
export const keepMemoryText = async (deps: MemoryTextDeps, requestId: string, source: ImportSource, text: string): Promise<MemoryFileKept> => {
  const kept = await deps.keep({ bytes: new TextEncoder().encode(text), filename: `${source}-memory.md`, mime: 'text/markdown', key: `memory-import:${requestId}` });
  if (kept.status !== 'saved') return { status: kept.status === 'not_saved' ? 'unavailable' : kept.status };
  await deps.appendFacts([memoryImportFact({ source, fileId: kept.file_id, revision: kept.revision, path: kept.path, at: deps.now() })]);
  return { status: 'kept', file_id: kept.file_id, revision: kept.revision };
};
