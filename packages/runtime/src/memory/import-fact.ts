import type { ImportSource, InboxFactInput } from '@waldo/contracts';
import { onboardingFact } from '../inbox/onboarding';
import { IMPORT_SOURCE_NAMES } from './import-ref';

// The onboarding event an uploaded memory or notes file lands as (owner request, 30 November). The upload route (lane C) keeps
// the file in the owner's workspace as an owner upload, then appends this fact; the loop run sees it with every new event and
// reads the file with read_import, so the setup follow-ups and the summary pick it up from memory. The note is a pointer in
// words, never the file's content: what to read and with which tool. A retried upload of the same revision is a duplicate.
export type MemoryImportUpload = Readonly<{ source: ImportSource; fileId: string; revision: number; path: string; at: number; traceId?: string }>;
const WHAT: Readonly<Record<ImportSource, string>> = { chatgpt: 'a ChatGPT export or memory file', claude: 'a Claude export or memory file', notes: 'their own notes about themselves', gemini: 'a Gemini memory file', grok: 'a Grok memory file' };

export const memoryImportFact = (upload: MemoryImportUpload): InboxFactInput => {
  const name = Array.from(upload.path.split('/').at(-1) ?? '').slice(0, 120).join(''); // fence: schema (a file name in the fact's note)
  const note = `The owner uploaded ${WHAT[upload.source]} (${name}). Read it with read_import (source ${upload.source}, file_id ${upload.fileId}, revision ${upload.revision}) and keep what matters with import_memories, labelled as from their ${IMPORT_SOURCE_NAMES[upload.source]}.`;
  return onboardingFact('memory_import', `${upload.fileId}:${upload.revision}`, upload.at, { event: 'page', count: 1, note }, upload.traceId);
};
