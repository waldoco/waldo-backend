import { OWNER_NOTE_PASS } from '../../src/memory/owner-note';

// The note pass every finished run ends with: one more call, over the memory_files tool alone. A scripted model answers it on
// its own, so a script written for the run is not spent on it.
export const isNotePass = (request: Readonly<{ system?: string }>): boolean => request.system?.includes(OWNER_NOTE_PASS) === true;
export const notePassDone = (model: string) => ({ ok: true as const, data: { model: model as never, text: '', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, latency_ms: 0 } });
