import { turnMemoryPrompt, type ClaimStore } from '../../src/memory/claims';

// What a turn shows of memory, read from the claims at each call, in place of the owner's memory files: for a test of how the
// turn carries its memory tail, not of what the files hold.
export const memoryTail = (memory: ClaimStore) => ({ memoryFiles: () => ({ top: '', tail: turnMemoryPrompt(memory, '') }) });
