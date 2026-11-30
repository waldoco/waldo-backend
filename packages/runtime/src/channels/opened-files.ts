import { LLM_ATTACHMENTS_MAX, type LLMAttachment } from '@waldo/contracts';

// Files the model opened from the owner's workspace during one turn (a PDF or photo the owner sent in an earlier message),
// attached to that turn's later model steps so the model reads the file itself. The book belongs to one owner's responder and
// is emptied as each turn starts: nothing is stored, and a turn never sees another turn's files.
// What one model request can carry is bounded by size, not by a count of files: the providers refuse a request past about
// 32 MB, so the encoded files of one request (the turn's own and those opened) stay under this, leaving room for the rest of
// the request. The request schema's own attachment bound (LLM_ATTACHMENTS_MAX) still applies.
export const ATTACHED_BYTES_PER_REQUEST = 24 * 1024 * 1024;
export type OpenedFile = 'attached' | 'limit_reached' | 'unavailable';
export type OpenFile = (key: string, file: LLMAttachment) => OpenedFile;

const sizeOf = (file: Pick<LLMAttachment, 'data_base64'>) => file.data_base64.length;

export const openedFilesBook = () => {
  let opened = new Map<string, LLMAttachment>();
  // How many files the turn's own message already hands the model, and their encoded size, so an opened file is promised
  // only where it fits.
  let carried = 0, carriedBytes = 0;
  const openedBytes = () => [...opened.values()].reduce((sum, file) => sum + sizeOf(file), 0);
  return {
    // A new turn, carrying `count` files of its own, `bytes` of them encoded.
    start(count: number, bytes = 0): void { opened = new Map(); carried = count; carriedBytes = bytes; },
    open: ((key, file) => {
      if (opened.has(key)) return 'attached';
      if (carried + opened.size >= LLM_ATTACHMENTS_MAX || carriedBytes + openedBytes() + sizeOf(file) > ATTACHED_BYTES_PER_REQUEST) return 'limit_reached';
      opened.set(key, file);
      return 'attached';
    }) satisfies OpenFile,
    // The files a model step carries: the turn's own first, then what the model opened, up to what one request takes.
    with(files: readonly LLMAttachment[]): LLMAttachment[] { return [...files, ...opened.values()].slice(0, LLM_ATTACHMENTS_MAX); },
  };
};
